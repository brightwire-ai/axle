#!/usr/bin/env node
/**
 * Schema-aware logical export / three-way|initial merge / CAS apply for Axle
 * canonical session/memory SQLite stores and selected durable files.
 *
 * Safety: INSERT-only inserts; UPDATE non-PK columns for updates; never
 * DELETE+reinsert on apply (CASCADE loss). Apply CAS-matches expected_target_hash
 * under BEGIN IMMEDIATE. Rollback CAS-matches after_hash and refuses when later
 * FK children / concurrent edits appear. Journal: pending_commit → committed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

function resolveFamiliesPath() {
  const env = process.env.CANONICAL_FAMILIES_JSON;
  if (env && fs.existsSync(env)) return env;
  const candidates = [];
  try {
    candidates.push(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'canonical-families.json'),
    );
  } catch {
    /* import.meta.url may be eval/stdin */
  }
  if (process.argv[1] && process.argv[1] !== '-' && process.argv[1] !== '/dev/stdin') {
    candidates.push(
      path.join(path.dirname(path.resolve(process.argv[1])), 'canonical-families.json'),
    );
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error(
    'canonical-families.json not found next to helper (stdin/eval requires staged helper+JSON or CANONICAL_FAMILIES_JSON)',
  );
}

const FAMILIES = JSON.parse(fs.readFileSync(resolveFamiliesPath(), 'utf8'));
const TOOL_VERSION = FAMILIES.tool_version || 3;
/** Global openclaw-state control-plane tables: archive-only in v5 (never live-merge/apply). */
const CONTROL_STATE_ARCHIVE_TABLES = Object.freeze([
  'session_state_events',
  'session_state_heads',
  'session_upstream_links',
]);
/** Repair-input layout for plan-control-cleanup (v4-import undo only). */
const CONTROL_EVENT_CLEANUP_PK = Object.freeze(['dedupe_key']);
const CONTROL_EVENT_CLEANUP_SKIP = Object.freeze(['sequence']);
const CONSISTENCY_WARNING =
  'Per-store read transactions only; not a global atomic snapshot while the source stays live. Re-export and reconcile watermarks.';

const EXCLUDED_PATH_RE =
  /(?:^|\/)(?:credentials|tokens|delivery-queue(?:-media)?|tmp|cache|litellm-end-user|auth-profiles\.json|node_modules|\.cache)(?:\/|$)/i;

const FILE_INCLUDE_RE = [
  /(?:^|\/)(?:MEMORY|DREAMS)\.md$/i,
  /(?:^|\/)memory\/dreaming\//i,
  /(?:^|\/)memory\/[^/]+\.md$/i,
  /(?:^|\/)sessions\/cold\/[^/]+$/i,
];

/** Table specs: pk array, mutability, FK order, optional flags. */
const TABLE_SPECS = {
  'openclaw-agent': [
    { name: 'schema_meta', pk: ['meta_key'], mutable: false, order: 1, skipMerge: true },
    { name: 'conversations', pk: ['conversation_id'], mutable: true, order: 10 },
    // entry_valid is a native derived validation cache (triggers reset to 0); never force-valid.
    {
      name: 'session_nodes',
      pk: ['session_key'],
      mutable: true,
      order: 20,
      skipColumns: ['entry_valid'],
    },
    { name: 'session_key_contract', pk: ['id'], mutable: true, order: 25 },
    {
      name: 'session_participants',
      pk: ['session_key', 'identity_namespace', 'actor_id'],
      mutable: true,
      order: 30,
    },
    { name: 'session_members', pk: ['session_key', 'identity_id'], mutable: true, order: 31 },
    { name: 'session_suggestions', pk: ['id'], mutable: true, order: 32 },
    { name: 'board_tabs', pk: ['session_key', 'tab_id'], mutable: true, order: 33 },
    { name: 'session_progress_cards', pk: ['session_key'], mutable: true, order: 34 },
    { name: 'heartbeat_outcomes', pk: ['session_key'], mutable: true, order: 35 },
    { name: 'board_widgets', pk: ['session_key', 'name'], mutable: true, order: 40 },
    { name: 'session_windows', pk: ['session_id'], mutable: true, order: 50 },
    {
      name: 'session_conversations',
      pk: ['session_id', 'conversation_id', 'role'],
      mutable: true,
      order: 60,
    },
    {
      name: 'session_pending_inputs',
      pk: ['input_id'],
      mutable: true,
      order: 70,
      skipColumns: ['seq'],
      archiveOnly: true,
      archiveSince: 4,
    },
    {
      name: 'session_input_completions',
      pk: ['session_id', 'idempotency_key'],
      mutable: false,
      order: 80,
    },
    {
      name: 'session_goal_operations',
      pk: ['session_key', 'operation_id'],
      mutable: false,
      order: 81,
    },
    { name: 'message_tool_run_outcomes', pk: ['id'], mutable: false, order: 82 },
    { name: 'transcript_events', pk: ['session_id', 'seq'], mutable: false, order: 90 },
    {
      name: 'transcript_event_identities',
      pk: ['session_id', 'event_id'],
      mutable: false,
      order: 100,
    },
    // Derived local projection rebuilt by runtime — archive-only since tool_version 6 (was canonical in v5).
    {
      name: 'session_transcript_active_events',
      pk: ['session_id', 'active_position'],
      mutable: false,
      order: 105,
      archiveOnly: true,
      archiveSince: 6,
    },
    {
      name: 'session_transcript_archives',
      pk: ['session_id', 'generation'],
      mutable: false,
      order: 110,
    },
    { name: 'session_transcript_cold_archives', pk: ['session_id'], mutable: false, order: 120 },
    { name: 'transcript_rewrite_watermarks', pk: ['session_id'], mutable: true, order: 130 },
    {
      name: 'memory_entry_origins',
      pk: ['entry_key', 'agent_id', 'session_id'],
      mutable: false,
      order: 140,
    },
    { name: 'memory_session_tombstones', pk: ['session_id'], mutable: true, order: 150 },
  ],
  'openclaw-state': [
    { name: 'schema_meta', pk: ['meta_key'], mutable: false, order: 1, skipMerge: true },
    { name: 'user_profiles', pk: ['id'], mutable: true, order: 10 },
    { name: 'user_profile_identities', pk: ['provider', 'subject'], mutable: true, order: 20 },
    { name: 'user_profile_emails', pk: ['email'], mutable: true, order: 30 },
    { name: 'user_preferences', pk: ['profile_id', 'pref_key'], mutable: true, order: 40 },
    { name: 'session_groups', pk: ['name'], mutable: true, order: 50 },
    // Control-plane signal/routing log — archive-only since tool_version 5 (inert; never live-merge).
    // Logical TABLE_SPEC stays portable (pk=dedupe_key, skip sequence) for legacy cleanup/repair.
    // Live archive export uses effectiveExportDef() physical-sequence identity (nullable dedupe_key).
    // biome-ignore format: tools/migrate/tests/test_canonical_state.py matches this line exactly
    { name: "session_state_events", pk: ["dedupe_key"], mutable: false, order: 60, skipColumns: ["sequence"], requirePk: true, archiveOnly: true, archiveSince: 5 },
    {
      name: 'session_state_heads',
      pk: ['session_key', 'agent_id'],
      mutable: true,
      order: 70,
      archiveOnly: true,
      archiveSince: 5,
    },
    {
      name: 'session_upstream_links',
      pk: ['session_key', 'agent_id'],
      mutable: true,
      order: 80,
      archiveOnly: true,
      archiveSince: 5,
    },
    // Row-scoped: only allowlisted namespaces merge; archive namespaces export inert; others excluded/fail-closed.
    {
      name: 'plugin_state_entries',
      pk: ['plugin_id', 'namespace', 'entry_key'],
      mutable: true,
      order: 90,
      rowPolicy: 'plugin_state',
    },
  ],
  'mempalace-kg': [
    { name: 'entities', pk: ['id'], mutable: true, order: 10 },
    { name: 'triples', pk: ['id'], mutable: true, order: 20 },
  ],
  'mempalace-logstream': [
    { name: 'events', pk: ['id'], mutable: false, order: 10 },
    { name: 'artifacts', pk: ['id'], mutable: false, order: 20 },
    { name: 'event_artifacts', pk: ['event_id', 'artifact_id'], mutable: false, order: 30 },
  ],
  'mempalace-chroma': [
    { name: 'tenants', pk: ['id'], mutable: false, order: 10 },
    { name: 'databases', pk: ['id'], mutable: false, order: 20 },
    { name: 'collections', pk: ['id'], mutable: false, order: 30 },
    { name: 'collection_metadata', pk: ['collection_id', 'key'], mutable: false, order: 40 },
    { name: 'segments', pk: ['id'], mutable: false, order: 50 },
    { name: 'segment_metadata', pk: ['segment_id', 'key'], mutable: false, order: 55 },
    { name: 'embeddings', pk: ['id'], mutable: false, order: 60 },
    { name: 'embedding_metadata', pk: ['id', 'key'], mutable: false, order: 70 },
    {
      name: 'embedding_metadata_array',
      pk: ['id', 'key', 'string_value', 'int_value', 'float_value', 'bool_value'],
      mutable: false,
      order: 75,
    },
    { name: 'migrations', pk: ['dir', 'version'], mutable: false, order: 80 },
    { name: 'max_seq_id', pk: ['segment_id'], mutable: false, order: 90 },
  ],
};

/** Exact plugin_state_entries (plugin_id, namespace) classification — recomputed from payload, never trusted from bundle flags. */
const PLUGIN_STATE_CANONICAL = Object.freeze({
  'memory-core': Object.freeze([
    'dreaming-daily-ingestion',
    'dreaming-session-ingestion-files',
    'dreaming-session-ingestion-seen',
    'short-term-meta',
    'short-term-phase-signals',
    'short-term-recall',
  ]),
  'core:memory-artifact-provenance': Object.freeze(['workspace-files']),
});
const PLUGIN_STATE_ARCHIVE = Object.freeze({
  'memory-core': Object.freeze(['memory-host.events', 'memory-host.event-cursors']),
  msteams: Object.freeze(['conversations', 'msteams.sent-messages']),
});
const PLUGIN_STATE_EXCLUDE = Object.freeze({
  browser: Object.freeze(['browser.session-tabs']),
});
const PLUGIN_STATE_FAIL_CLOSED_PLUGINS = Object.freeze(
  new Set(['memory-core', 'core:memory-artifact-provenance']),
);

const GENERATION_COORDINATION_RE =
  /^runtime\/(?:agents\/[^/]+\/agent\/openclaw-agent|state\/openclaw)\.sqlite\.(?:generation-(?:lock|writer)|reindex-lock)\.sqlite$/;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function die(msg, code = 2) {
  process.stderr.write(`canonical-state: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

function ensureDir(p, mode = 0o700) {
  fs.mkdirSync(p, { recursive: true, mode });
  try {
    fs.chmodSync(p, mode);
  } catch {
    /* ignore */
  }
}

function writeJson(p, obj, mode = 0o600) {
  ensureDir(path.dirname(p));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', { mode });
  try {
    fs.chmodSync(p, mode);
  } catch {
    /* ignore */
  }
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function normalizeRoot(root) {
  const abs = path.resolve(root);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) die(`root not a directory: ${root}`);
  return abs;
}

function assertSafeRel(root, rel) {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`path traversal rejected: ${rel}`);
  }
  const abs = path.resolve(root, rel);
  const rootAbs = path.resolve(root);
  if (!abs.startsWith(rootAbs + path.sep) && abs !== rootAbs) {
    throw new Error(`path escapes root: ${rel}`);
  }
  // Reject if any ancestor under root is a symlink
  let cur = rootAbs;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  for (const part of parts) {
    cur = path.join(cur, part);
    if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
      throw new Error(`symlink rejected: ${path.relative(rootAbs, cur)}`);
    }
  }
  return abs;
}

/**
 * Canonical durable-file scope: relative, no traversal, not EXCLUDED_PATH_RE,
 * and must match at least one FILE_INCLUDE_RE (MEMORY/DREAMS, memory/dreaming,
 * memory/*.md, sessions/cold). Exclusion wins over include (e.g. credentials/MEMORY.md).
 */
function normalizeCanonicalFileRel(rel) {
  if (!rel || typeof rel !== 'string') throw new Error('canonical file path missing');
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`path traversal rejected: ${rel}`);
  }
  const norm = rel.split(/[\\/]/).join('/');
  if (!norm || norm.startsWith('/')) throw new Error(`path traversal rejected: ${rel}`);
  if (EXCLUDED_PATH_RE.test(norm)) {
    throw new Error(`canonical file path excluded: ${norm}`);
  }
  if (!FILE_INCLUDE_RE.some((re) => re.test(norm))) {
    throw new Error(`canonical file path out of scope: ${norm}`);
  }
  return norm;
}

function assertCanonicalFileRel(root, rel) {
  const norm = normalizeCanonicalFileRel(rel);
  return assertSafeRel(root, norm);
}

function walkFiles(root) {
  const out = [];
  function rec(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.cache') continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) rec(full);
      else if (e.isFile()) out.push(full);
    }
  }
  rec(root);
  return out.sort();
}

function stableFileRead(abs) {
  const before = fs.statSync(abs);
  const buf = fs.readFileSync(abs);
  const after = fs.statSync(abs);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error(`unstable file read: ${abs}`);
  }
  return { buf, bytes: buf.length, sha256: sha256(buf), stable: true };
}

function iterateJsonlFile(abs, onLine) {
  const fd = fs.openSync(abs, 'r');
  const chunk = Buffer.alloc(1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let nLines = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      pending += decoder.write(chunk.subarray(0, n));
      let idx;
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        if (!line.trim()) continue;
        onLine(JSON.parse(line), nLines++);
      }
    }
    pending += decoder.end();
    if (pending.trim()) onLine(JSON.parse(pending), nLines++);
  } finally {
    fs.closeSync(fd);
  }
  return nLines;
}

function loadTableFile(tablePath) {
  const table = readJson(tablePath);
  if (Array.isArray(table.rows)) return table;
  if (table.rows_file) {
    const rowsAbs = assertSafeRel(path.dirname(tablePath), table.rows_file);
    if (fs.existsSync(rowsAbs) && fs.lstatSync(rowsAbs).isSymbolicLink()) {
      throw new Error(`symlink rejected rows_file: ${table.rows_file}`);
    }
    const rows = [];
    const n = iterateJsonlFile(rowsAbs, (rec) => rows.push(rec));
    if (table.row_count != null && n !== table.row_count) {
      throw new Error(`rows_file count ${n} != row_count ${table.row_count} for ${tablePath}`);
    }
    table.rows = rows;
    return table;
  }
  table.rows = table.rows || [];
  return table;
}

function writeTableBundle(dir, tableObj) {
  // Bounded format: small metadata JSON + per-table rows JSONL (no giant rows[] string)
  ensureDir(dir, 0o700);
  const rowsFile = `${tableObj.name}.rows.jsonl`;
  const rowsAbs = path.join(dir, rowsFile);
  const fd = fs.openSync(rowsAbs, 'w', 0o600);
  try {
    for (const r of tableObj.rows || []) {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      fs.writeSync(fd, JSON.stringify(r) + '\n');
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(rowsAbs, 0o600);
  } catch {
    /* ignore */
  }
  const meta = { ...tableObj };
  delete meta.rows;
  meta.row_count = tableObj.row_count ?? (tableObj.rows || []).length;
  meta.rows_file = rowsFile;
  meta.format = 'jsonl-v1';
  writeJson(path.join(dir, `${tableObj.name}.json`), meta);
}

function openReadTx(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only=ON');
  db.exec('BEGIN');
  return db;
}

function closeReadTx(db) {
  try {
    db.exec('ROLLBACK');
  } catch {
    /* ignore */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
}

function tableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((r) => r.name);
}

function tableSql(db, name) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name);
  return row?.sql || null;
}

function pragmaColumns(db, name) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all();
}

function matchGlob(rel, glob) {
  const re = new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*') +
      '$',
  );
  return re.test(rel);
}

function detectFamily(rel, db) {
  const names = new Set(tableNames(db));
  for (const [family, meta] of Object.entries(FAMILIES.families)) {
    if ((meta.path_globs || []).some((g) => matchGlob(rel, g))) return family;
  }
  if (names.has('session_nodes') && names.has('schema_meta')) return 'openclaw-agent';
  if (names.has('user_profiles') && names.has('schema_meta')) return 'openclaw-state';
  if (names.has('entities') && names.has('triples')) return 'mempalace-kg';
  if (names.has('events') && names.has('artifacts') && !names.has('embeddings'))
    return 'mempalace-logstream';
  if (names.has('embeddings') && names.has('collections')) return 'mempalace-chroma';
  return 'unknown';
}

function familyMeta(family) {
  return FAMILIES.families[family] || null;
}

function tableSpecs(family) {
  return TABLE_SPECS[family] || [];
}

function classifyTables(family, names) {
  const meta = familyMeta(family);
  if (!meta) throw new Error(`unknown schema family: ${family}`);
  const known = new Set(meta.known || []);
  const canonical = new Set(meta.canonical || []);
  const archiveOnly = new Set(meta.archive_only || []);
  const unknown = [...names].filter((n) => !known.has(n));
  if (unknown.length) {
    throw new Error(`${family}: unknown tables fail-closed: ${unknown.join(', ')}`);
  }
  return {
    canonical,
    archiveOnly,
    importable: meta.importable !== false,
    blocker: meta.blocker || null,
  };
}

function schemaFingerprint(db, tableNamesList) {
  const parts = [];
  for (const name of [...tableNamesList].sort()) {
    const sql = tableSql(db, name);
    if (sql) parts.push(sql.replace(/\s+/g, ' ').trim());
  }
  let meta = null;
  if (tableNames(db).includes('schema_meta')) {
    meta = db
      .prepare(
        'SELECT meta_key, role, schema_version, agent_id, app_version FROM schema_meta ORDER BY meta_key',
      )
      .all();
  }
  const userVersion = db.prepare('PRAGMA user_version').get()?.user_version;
  return {
    fingerprint: sha256(parts.join('\n')),
    schema_meta: meta,
    user_version: userVersion,
    tables: [...tableNamesList].sort(),
  };
}

function encodeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return { $type: 'bigint', value: v.toString() };
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return { $type: 'blob', base64: Buffer.from(v).toString('base64') };
  }
  return v;
}

function decodeValue(v) {
  if (v && typeof v === 'object' && v.$type === 'blob') return Buffer.from(v.base64, 'base64');
  if (v && typeof v === 'object' && v.$type === 'bigint') return BigInt(v.value);
  return v;
}

function rowPayload(row, skipColumns = []) {
  const skip = new Set(skipColumns);
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (skip.has(k)) continue;
    out[k] = encodeValue(v);
  }
  return out;
}

function payloadHash(payload) {
  return sha256(JSON.stringify(payload));
}

function pkTuple(row, pkCols) {
  return pkCols.map((c) => {
    const v = row[c];
    if (v === null || v === undefined) return null;
    if (typeof v === 'object' && v.$type === 'blob') return { $type: 'blob', base64: v.base64 };
    if (typeof v === 'object' && v.$type === 'bigint') return v.value;
    return v;
  });
}

function pkKey(tuple) {
  return JSON.stringify(tuple);
}

function discoverSqlitePaths(root) {
  const found = [];
  for (const f of walkFiles(root)) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    if (!/\.(sqlite3?|db)$/i.test(rel)) continue;
    if (/-wal$|-shm$|-journal$/i.test(rel)) continue;
    // Runtime generation coordination uses an empty SQLite file solely for locking.
    // A future file with tables is not silently discarded.
    if (GENERATION_COORDINATION_RE.test(rel)) {
      const lockDb = openReadTx(f);
      try {
        if (tableNames(lockDb).length)
          throw new Error(`generation coordination DB has tables; review required: ${rel}`);
      } finally {
        closeReadTx(lockDb);
      }
      continue;
    }
    // Only consider paths under known trees; anything else sqlite-like under those trees is fail-closed later
    if (
      rel.startsWith('runtime/agents/') ||
      rel.startsWith('runtime/state/') ||
      rel.startsWith('mempalace/')
    ) {
      found.push(rel);
    }
  }
  return found.sort();
}

function classifyPluginStateRow(pluginId, namespace) {
  const pid = String(pluginId ?? '');
  const ns = String(namespace ?? '');
  if ((PLUGIN_STATE_CANONICAL[pid] || []).includes(ns)) {
    return { class: 'canonical', plugin_id: pid, namespace: ns };
  }
  if ((PLUGIN_STATE_ARCHIVE[pid] || []).includes(ns)) {
    return { class: 'archive', plugin_id: pid, namespace: ns };
  }
  if ((PLUGIN_STATE_EXCLUDE[pid] || []).includes(ns)) {
    return { class: 'exclude', plugin_id: pid, namespace: ns };
  }
  if (PLUGIN_STATE_FAIL_CLOSED_PLUGINS.has(pid)) {
    throw new Error(
      `plugin_state_entries: unknown namespace fail-closed until classified: ${pid}/${ns}`,
    );
  }
  // Unrelated credential/config/plugin state — exclude, never export or merge.
  return {
    class: 'exclude',
    plugin_id: pid,
    namespace: ns,
    reason: 'unclassified_non_memory_plugin',
  };
}

function assertPluginStateRowApplicable(row) {
  const cls = classifyPluginStateRow(row?.plugin_id, row?.namespace);
  if (cls.class !== 'canonical') {
    throw new Error(
      `refusing apply for plugin_state_entries class=${cls.class}: ${cls.plugin_id}/${cls.namespace}`,
    );
  }
  return cls;
}

/**
 * Archive export identity override for session_state_events only.
 * Logical TABLE_SPEC stays portable (dedupe_key / skip sequence) for cleanup/repair;
 * live export must retain every physical sequence including null dedupe_key rows.
 */
function effectiveExportDef(def) {
  if (!def) return def;
  if (def.name === 'session_state_events' && def.archiveOnly) {
    return {
      ...def,
      pk: ['sequence'],
      skipColumns: [],
      requirePk: true,
    };
  }
  return def;
}

function tableMetaShell(db, def, { archiveOnly = !!def.archiveOnly } = {}) {
  const cols = pragmaColumns(db, def.name);
  if (!cols.length) return null;
  const colNames = cols.map((c) => c.name);
  for (const c of def.pk) {
    if (!colNames.includes(c)) throw new Error(`table ${def.name} missing pk column ${c}`);
  }
  return {
    name: def.name,
    pk: def.pk,
    mutable: !!def.mutable,
    order: def.order,
    archiveOnly: !!archiveOnly,
    skipMerge: !!def.skipMerge,
    skipColumns: def.skipColumns || [],
    rowPolicy: def.rowPolicy || null,
    columns: colNames,
    column_types: Object.fromEntries(cols.map((c) => [c.name, c.type])),
    ddl: tableSql(db, def.name),
  };
}

function encodeExportedRow(def, row) {
  const payload = rowPayload(row, def.skipColumns || []);
  if (def.requirePk) {
    for (const c of def.pk) {
      if (payload[c] === null || payload[c] === undefined || payload[c] === '') {
        throw new Error(`${def.name}: row missing required logical pk ${c}; refuse export`);
      }
    }
  }
  const pk = pkTuple(payload, def.pk);
  return { pk, hash: payloadHash(payload), row: payload };
}

/** Export one physical table. Row-policy tables return {canonical, archive, namespace_counts}. */
function exportTable(db, def) {
  const exportDef = effectiveExportDef(def);
  const shell = tableMetaShell(db, exportDef);
  if (!shell) return null;

  if (exportDef.rowPolicy === 'plugin_state') {
    const canonicalRows = [];
    const archiveRows = [];
    const seen = new Set();
    const namespace_counts = {};
    const stmt = db.prepare(`SELECT * FROM ${quoteIdent(exportDef.name)}`);
    for (const row of stmt.iterate()) {
      const encoded = encodeExportedRow(exportDef, row);
      const key = pkKey(encoded.pk);
      if (seen.has(key)) throw new Error(`${exportDef.name}: duplicate logical pk ${key}`);
      seen.add(key);
      const cls = classifyPluginStateRow(encoded.row.plugin_id, encoded.row.namespace);
      const nk = `${cls.plugin_id}\0${cls.namespace}`;
      if (!namespace_counts[nk]) {
        namespace_counts[nk] = {
          plugin_id: cls.plugin_id,
          namespace: cls.namespace,
          class: cls.class,
          rows: 0,
        };
      }
      namespace_counts[nk].rows++;
      if (cls.class === 'exclude') continue;
      if (cls.class === 'archive') archiveRows.push(encoded);
      else if (cls.class === 'canonical') canonicalRows.push(encoded);
      else throw new Error(`${exportDef.name}: unexpected row class ${cls.class}`);
    }
    const sortRows = (rows) => rows.sort((a, b) => (pkKey(a.pk) < pkKey(b.pk) ? -1 : 1));
    sortRows(canonicalRows);
    sortRows(archiveRows);
    return {
      rowPolicy: 'plugin_state',
      namespace_counts: Object.values(namespace_counts).sort((a, b) =>
        a.plugin_id === b.plugin_id
          ? a.namespace < b.namespace
            ? -1
            : 1
          : a.plugin_id < b.plugin_id
            ? -1
            : 1,
      ),
      canonical: {
        ...shell,
        archiveOnly: false,
        row_count: canonicalRows.length,
        rows: canonicalRows,
      },
      archive: {
        ...shell,
        archiveOnly: true,
        row_count: archiveRows.length,
        rows: archiveRows,
      },
    };
  }

  const encoded = [];
  const seen = new Set();
  const stmt = db.prepare(`SELECT * FROM ${quoteIdent(exportDef.name)}`);
  for (const row of stmt.iterate()) {
    const item = encodeExportedRow(exportDef, row);
    const key = pkKey(item.pk);
    if (seen.has(key)) throw new Error(`${exportDef.name}: duplicate logical pk ${key}`);
    seen.add(key);
    encoded.push(item);
  }
  encoded.sort((a, b) => (pkKey(a.pk) < pkKey(b.pk) ? -1 : 1));
  return {
    ...shell,
    row_count: encoded.length,
    rows: encoded,
  };
}

function flattenExportedTable(exported) {
  if (!exported) return [];
  if (exported.rowPolicy === 'plugin_state') {
    const out = [exported.canonical];
    // Always retain archive slice metadata (may be empty) so operators see inert export.
    out.push(exported.archive);
    return out;
  }
  return [exported];
}

function hexRel(rel) {
  return Buffer.from(rel.split(path.sep).join('/'), 'utf8').toString('hex');
}

function computeChromaLogicalCanonical(tables) {
  // Logical parity: collection_name + embedding_id + metadata values (not physical UUIDs/seq/vectors).
  const collections = tables.collections?.rows || [];
  const segments = tables.segments?.rows || [];
  const embeddings = tables.embeddings?.rows || [];
  const metadata = tables.embedding_metadata?.rows || [];
  const colNameById = new Map();
  for (const c of collections) {
    const id = c.row.id;
    const name = c.row.name;
    if (id != null && name != null) colNameById.set(id, name);
  }
  const segCollection = new Map();
  for (const s of segments) {
    segCollection.set(s.row.id, s.row.collection);
  }
  const metaByEmbId = new Map();
  for (const m of metadata) {
    const id = m.row.id;
    if (!metaByEmbId.has(id)) metaByEmbId.set(id, []);
    metaByEmbId.get(id).push({
      key: m.row.key,
      string_value: m.row.string_value ?? null,
      int_value: m.row.int_value ?? null,
      float_value: m.row.float_value ?? null,
      bool_value: m.row.bool_value ?? null,
    });
  }
  const grouped = new Map();
  for (const e of embeddings) {
    const embId = e.row.embedding_id;
    const segId = e.row.segment_id;
    const colId = segCollection.get(segId);
    const colName = colNameById.get(colId);
    if (colName == null || embId == null) continue;
    const key = sha256(`${colName}\0${embId}`);
    const rows = (metaByEmbId.get(e.row.id) || [])
      .slice()
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    grouped.set(key, {
      key_sha256: key,
      metadata_sha256: sha256(JSON.stringify(rows)),
      document_present: rows.some((x) => x.key === 'chroma:document'),
    });
  }
  const docs = [...grouped.values()].sort((a, b) => (a.key_sha256 < b.key_sha256 ? -1 : 1));
  return { documents: docs.length, records: docs, canonical_hash: sha256(JSON.stringify(docs)) };
}

function exportDatabase(root, rel) {
  const abs = assertSafeRel(root, rel);
  const db = openReadTx(abs);
  try {
    const names = tableNames(db);
    const family = detectFamily(rel, db);
    if (family === 'unknown') throw new Error(`unknown schema family for ${rel}; refusing export`);
    const classified = classifyTables(family, names);
    const specs = tableSpecs(family).filter(
      (t) => names.includes(t.name) && classified.canonical.has(t.name),
    );
    const fpTables = specs.map((t) => t.name);
    if (names.includes('schema_meta') && !fpTables.includes('schema_meta'))
      fpTables.push('schema_meta');
    const fp = schemaFingerprint(db, fpTables);
    const tables = [];
    const plugin_state_namespaces = [];
    for (const def of specs.sort((a, b) => a.order - b.order)) {
      const exported = exportTable(db, def);
      if (exported?.rowPolicy === 'plugin_state') {
        plugin_state_namespaces.push(...exported.namespace_counts);
      }
      tables.push(...flattenExportedTable(exported));
    }
    // Logical chroma map uses canonical (non-archive) slices only.
    const tableMap = Object.fromEntries(
      tables.filter((t) => !t.archiveOnly).map((t) => [t.name, t]),
    );
    const logical_canonical =
      family === 'mempalace-chroma' ? computeChromaLogicalCanonical(tableMap) : null;
    return {
      path: rel,
      family,
      schema: fp,
      importable: classified.importable,
      blocker: classified.blocker,
      exported_at: new Date().toISOString(),
      logical_canonical,
      plugin_state_namespaces: plugin_state_namespaces.length ? plugin_state_namespaces : undefined,
      tables,
    };
  } finally {
    closeReadTx(db);
  }
}

function exportFiles(root) {
  const files = [];
  for (const abs of walkFiles(root)) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    if (!FILE_INCLUDE_RE.some((re) => re.test(rel))) continue;
    if (/\.(sqlite3?|db)(-wal|-shm|-journal)?$/i.test(rel)) continue;
    const canon = normalizeCanonicalFileRel(rel);
    assertCanonicalFileRel(root, canon);
    const read = stableFileRead(abs);
    files.push({
      path: canon,
      bytes: read.bytes,
      sha256: read.sha256,
      content_base64: read.buf.toString('base64'),
    });
  }
  return files;
}

function exportRoot(root, outDir, label = 'source') {
  root = normalizeRoot(root);
  ensureDir(outDir, 0o700);
  const dbs = discoverSqlitePaths(root);
  const stores = [];
  for (const rel of dbs) {
    const store = exportDatabase(root, rel);
    const storeDir = path.join(outDir, 'stores', Buffer.from(rel).toString('hex'));
    ensureDir(storeDir, 0o700);
    const ddl_by_table = Object.fromEntries(
      store.tables.filter((t) => t.ddl).map((t) => [t.name, t.ddl]),
    );
    if (store.schema?.tables?.includes?.('schema_meta') && !ddl_by_table.schema_meta) {
      /* fingerprint tables list may include schema_meta even when skipMerge */
    }
    writeJson(path.join(storeDir, 'meta.json'), {
      path: store.path,
      family: store.family,
      schema: store.schema,
      importable: store.importable,
      blocker: store.blocker,
      exported_at: store.exported_at,
      logical_canonical: store.logical_canonical,
      plugin_state_namespaces: store.plugin_state_namespaces || null,
      ddl_by_table,
    });
    for (const t of store.tables) {
      const sub = t.archiveOnly ? 'archive' : 'tables';
      writeTableBundle(path.join(storeDir, sub), t);
    }
    stores.push({
      id: Buffer.from(rel).toString('hex'),
      path: store.path,
      family: store.family,
      schema_fingerprint: store.schema.fingerprint,
      schema_meta: store.schema.schema_meta,
      importable: store.importable,
      blocker: store.blocker,
      logical_canonical: store.logical_canonical
        ? {
            documents: store.logical_canonical.documents,
            canonical_hash: store.logical_canonical.canonical_hash,
          }
        : null,
      plugin_state_namespaces: store.plugin_state_namespaces || null,
      tables: store.tables
        .filter((t) => !t.archiveOnly)
        .map((t) => ({ name: t.name, rows: t.row_count, mutable: t.mutable, has_ddl: !!t.ddl })),
      archive_tables: store.tables
        .filter((t) => t.archiveOnly)
        .map((t) => ({ name: t.name, rows: t.row_count })),
    });
  }
  const files = exportFiles(root);
  for (const f of files) {
    const dest = path.join(outDir, 'files', f.path);
    ensureDir(path.dirname(dest), 0o700);
    fs.writeFileSync(dest, Buffer.from(f.content_base64, 'base64'), { mode: 0o600 });
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    writeJson(dest + '.meta.json', { path: f.path, bytes: f.bytes, sha256: f.sha256 });
  }
  const manifest = {
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    label,
    exported_at: new Date().toISOString(),
    consistency: CONSISTENCY_WARNING,
    stores,
    files: files.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h })),
    chroma_import_blocker: FAMILIES.families['mempalace-chroma']?.blocker,
    rebuild_on_target: [
      'openclaw memory index --force --agent <id>  # memorySearch / sqlite-vec / FTS only',
      'session_transcript_active_events is archive-only derived projection (never merge/apply; preserve native Azure view)',
      'MemPalace Chroma documents: export/verify only; apply blocked pending MemPalace/Chroma owning API',
    ],
    excluded: [
      'credentials/tokens/auth_profile_*/secret_store/device_*/delivery_queue',
      'cron_jobs/cron_run_receipts/worker_session_placements',
      'memory_index_* / embedding_cache / *_fts / *_vec / standing_intents',
      'session_pending_inputs (archived inert; never applied as executable)',
      'session_state_events/heads/upstream_links (control-plane signal/routing; archive inert, never live-merge — pruned heads are not missing canonical facts)',
      'session_transcript_active_events (derived active projection; archive inert, never live-merge — native target view preserved)',
      'plugin_state archive namespaces (memory-host.events/cursors, msteams conversations/sent-messages) — export inert, never apply',
      'plugin_state excluded (browser.session-tabs and unrelated plugin/auth/config state)',
      'raw live sqlite/WAL byte copies',
    ],
  };
  writeJson(path.join(outDir, 'manifest.json'), manifest);
  return summarizeManifest(manifest);
}

function summarizeManifest(manifest) {
  return {
    ok: true,
    tool_version: manifest.tool_version,
    label: manifest.label,
    stores: manifest.stores.map((s) => ({
      path: s.path,
      family: s.family,
      schema_fingerprint: s.schema_fingerprint,
      importable: s.importable,
      tables: s.tables,
      archive_tables: s.archive_tables,
    })),
    files: manifest.files.length,
    consistency: manifest.consistency,
  };
}

/**
 * Archive-under-tables/ is forged only at/after the table's archiveSince version.
 * Historical immutable bundles keep their contemporary layout (e.g. v5 active projection
 * was canonical under tables/; v6+ must place it under archive/).
 */
function archiveOnlyEnforcedForVersion(spec, tableName, toolVersion) {
  const tv = Number(toolVersion);
  if (CONTROL_STATE_ARCHIVE_TABLES.includes(tableName)) {
    const since = Number(spec?.archiveSince || 5);
    return tv >= since;
  }
  if (!spec?.archiveOnly) return false;
  const since = Number(spec.archiveSince || TOOL_VERSION);
  return tv >= since;
}

function loadBundle(bundleDir, { acceptVersions = null } = {}) {
  const manifest = readJson(path.join(bundleDir, 'manifest.json'));
  const accepted = acceptVersions || [TOOL_VERSION];
  if (!accepted.includes(manifest.tool_version)) {
    throw new Error(
      `unsupported bundle tool_version ${manifest.tool_version}; accepted ${accepted.join(',')}`,
    );
  }
  const stores = [];
  for (const s of manifest.stores) {
    const storeDir = path.join(bundleDir, 'stores', s.id);
    const meta = readJson(path.join(storeDir, 'meta.json'));
    if (meta.schema?.fingerprint !== s.schema_fingerprint) {
      throw new Error(`bundle integrity: store ${s.path} fingerprint mismatch vs manifest`);
    }
    const tables = {};
    const archive = {};
    for (const t of s.tables || []) {
      // Per-table archiveSince — do not apply future archive rules to older immutable bundles.
      const spec = findSpec(s.family || meta.family, t.name);
      if (archiveOnlyEnforcedForVersion(spec, t.name, manifest.tool_version)) {
        throw new Error(
          `bundle integrity: archive-only table ${t.name} must not appear under tables/ (forged archive apply)`,
        );
      }
      const table = loadTableFile(path.join(storeDir, 'tables', `${t.name}.json`));
      if (table.row_count !== t.rows)
        throw new Error(`bundle integrity: ${s.path}::${t.name} row_count mismatch`);
      // Recompute row policy from payloads — refuse forged archive/unknown rows in canonical slice.
      if (table.rowPolicy === 'plugin_state' || t.name === 'plugin_state_entries') {
        for (const r of table.rows || []) {
          assertPluginStateRowApplicable(r.row);
        }
      }
      tables[t.name] = table;
    }
    for (const t of s.archive_tables || []) {
      const table = loadTableFile(path.join(storeDir, 'archive', `${t.name}.json`));
      if (table.row_count !== t.rows)
        throw new Error(`bundle integrity: ${s.path}::archive::${t.name} row_count mismatch`);
      // Never overwrite canonical tables[t.name] — same physical table may have both slices.
      archive[t.name] = table;
      if (t.name === 'plugin_state_entries') {
        for (const r of table.rows || []) {
          const cls = classifyPluginStateRow(r.row.plugin_id, r.row.namespace);
          if (cls.class !== 'archive') {
            throw new Error(
              `bundle integrity: archive slice contains non-archive plugin_state row ${cls.plugin_id}/${cls.namespace}`,
            );
          }
        }
      }
    }
    stores.push({
      ...meta,
      id: s.id,
      tables,
      archive,
      schema_fingerprint: s.schema_fingerprint,
      logical_canonical: meta.logical_canonical || s.logical_canonical || null,
      ddl_by_table: meta.ddl_by_table || {},
    });
  }
  const files = {};
  for (const f of manifest.files || []) {
    const rel = normalizeCanonicalFileRel(f.path);
    if (rel !== String(f.path).split(/[\\/]/).join('/')) {
      throw new Error(`bundle integrity: file path normalization mismatch ${f.path}`);
    }
    const fileRoot = path.join(bundleDir, 'files');
    const abs = assertSafeRel(fileRoot, rel);
    const metaAbs = assertSafeRel(fileRoot, `${rel}.meta.json`);
    const meta = readJson(metaAbs);
    const buf = fs.readFileSync(abs);
    const h = sha256(buf);
    if (h !== f.sha256 || h !== meta.sha256)
      throw new Error(`bundle integrity: file hash mismatch ${f.path}`);
    if (meta.path && normalizeCanonicalFileRel(meta.path) !== rel) {
      throw new Error(`bundle integrity: file meta path mismatch ${f.path}`);
    }
    files[rel] = { ...meta, path: rel, content_base64: buf.toString('base64'), hash: h };
  }
  return { manifest, stores, files };
}

function indexTable(table) {
  const map = new Map();
  for (const r of table.rows) {
    const key = pkKey(r.pk);
    if (map.has(key)) throw new Error(`${table.name}: duplicate pk ${key}`);
    map.set(key, r);
  }
  return map;
}

function exportTargetStore(root, rel, family, expectedFingerprint) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) {
    return { path: rel, family, schema: { fingerprint: null }, tables: {}, missing: true };
  }
  assertSafeRel(root, rel);
  const db = openReadTx(abs);
  try {
    const detected = detectFamily(rel, db);
    if (detected !== family) throw new Error(`target ${rel} family ${detected} != ${family}`);
    const names = tableNames(db);
    classifyTables(family, names);
    const allSpecs = tableSpecs(family).filter(
      (t) => names.includes(t.name) && familyMeta(family).canonical.includes(t.name),
    );
    const fpTables = allSpecs.map((t) => t.name);
    if (names.includes('schema_meta') && !fpTables.includes('schema_meta'))
      fpTables.push('schema_meta');
    const fp = schemaFingerprint(db, fpTables);
    if (expectedFingerprint && fp.fingerprint !== expectedFingerprint) {
      throw new Error(
        `schema fingerprint mismatch for ${rel}: target ${fp.fingerprint} != bundle ${expectedFingerprint}`,
      );
    }
    const tables = {};
    for (const def of allSpecs.filter((t) => !t.archiveOnly)) {
      const exported = exportTable(db, def);
      // Merge/apply scope: canonical rows only (row-policy archive/exclude never enter maps).
      if (exported?.rowPolicy === 'plugin_state') tables[def.name] = exported.canonical;
      else if (exported) tables[def.name] = exported;
    }
    const logical_canonical =
      family === 'mempalace-chroma' ? computeChromaLogicalCanonical(tables) : null;
    return { path: rel, family, schema: fp, tables, logical_canonical, missing: false };
  } finally {
    closeReadTx(db);
  }
}

function loadResolutionManifest(p) {
  if (!p) return null;
  const man = readJson(p);
  if (man.tool !== 'canonical-state') throw new Error('resolution manifest tool mismatch');
  if (man.tool_version !== TOOL_VERSION) {
    throw new Error(`resolution tool_version ${man.tool_version} != ${TOOL_VERSION}`);
  }
  if (!Array.isArray(man.resolutions)) throw new Error('resolution manifest missing resolutions[]');
  for (const r of man.resolutions) {
    if (r.action !== 'preserve-target') {
      throw new Error(`resolution action ${r.action} unsupported; only preserve-target allowed`);
    }
    if (!r.store || !r.table || !r.pk || !r.reason)
      throw new Error('resolution requires store/table/pk/reason');
    if (!r.expected_source_hash || !r.expected_target_hash) {
      throw new Error('resolution requires expected_source_hash and expected_target_hash');
    }
  }
  return man;
}

function resolutionKey(store, table, pk) {
  return `${store}::${table}::${pkKey(pk)}`;
}

function threeWayRow(tableName, mutable, baseline, source, target, mode) {
  const b = baseline?.hash;
  const s = source?.hash;
  const t = target?.hash;
  if (!source && !target) return null;
  if (mode === 'initial') {
    if (source && !target) {
      return {
        action: 'insert',
        row: source,
        reason: 'initial_source_only',
        expected_target_hash: null,
      };
    }
    if (source && target && s === t) {
      return { action: 'noop', reason: 'initial_already_present', expected_target_hash: t };
    }
    if (source && target && s !== t) {
      return {
        action: 'conflict',
        reason: 'initial_shared_conflict',
        detail: `${tableName}: shared pk differs; initial mode never overwrites`,
        expected_target_hash: t,
      };
    }
    if (!source && target) {
      return { action: 'preserve_target', reason: 'initial_target_only', expected_target_hash: t };
    }
  }
  if (source && target && s === t) {
    return { action: 'noop', reason: 'source_equals_target', expected_target_hash: t };
  }
  if (source && !target) {
    return { action: 'insert', row: source, reason: 'source_only', expected_target_hash: null };
  }
  if (!source && target) {
    if (!baseline)
      return {
        action: 'preserve_target',
        reason: 'target_only_no_baseline',
        expected_target_hash: t,
      };
    if (b === t) {
      return {
        action: 'conflict',
        reason: 'source_deleted_unsupported',
        detail: `${tableName}: deletes are not auto-applied`,
        expected_target_hash: t,
      };
    }
    return {
      action: 'conflict',
      reason: 'delete_with_target_edit',
      detail: `${tableName}: source deleted while target diverged`,
      expected_target_hash: t,
    };
  }
  if (!mutable) {
    return {
      action: 'conflict',
      reason: 'immutable_payload_mismatch',
      detail: `${tableName}: immutable pk exists on target with different payload`,
      expected_target_hash: t,
    };
  }
  if (!baseline) {
    return {
      action: 'conflict',
      reason: 'missing_baseline',
      detail: `${tableName}: mutable dual presence without baseline`,
      expected_target_hash: t,
    };
  }
  if (b === s && b !== t)
    return { action: 'preserve_target', reason: 'target_edited', expected_target_hash: t };
  if (b === t && b !== s) {
    return {
      action: 'update',
      row: source,
      reason: 'source_edited',
      expected_target_hash: t,
      before: target,
    };
  }
  if (b !== s && b !== t && s !== t) {
    return {
      action: 'conflict',
      reason: 'dual_edit',
      detail: `${tableName}: baseline/source/target all differ`,
      expected_target_hash: t,
    };
  }
  return { action: 'noop', reason: 'resolved_equal', expected_target_hash: t };
}

function planMerge(
  baselineBundle,
  sourceBundle,
  targetRoot,
  { mode = 'three-way', resolution = null } = {},
) {
  targetRoot = normalizeRoot(targetRoot);
  if (!['three-way', 'initial'].includes(mode)) throw new Error(`unknown merge mode ${mode}`);
  if (mode === 'three-way' && !baselineBundle) throw new Error('three-way mode requires baseline');
  const resolutionMan =
    typeof resolution === 'string' ? loadResolutionManifest(resolution) : resolution;
  const resolutionMap = new Map();
  for (const r of resolutionMan?.resolutions || []) {
    resolutionMap.set(resolutionKey(r.store, r.table, r.pk), r);
  }
  const ops = [];
  const conflicts = [];
  const summary = {
    insert: 0,
    update: 0,
    noop: 0,
    preserve_target: 0,
    conflict: 0,
    files_copy: 0,
    files_preserve: 0,
    chroma_verify_only: 0,
    chroma_logical_equal: 0,
    resolved_preserve: 0,
  };
  const storeFingerprints = {};

  const baseByPath = new Map((baselineBundle?.stores || []).map((s) => [s.path, s]));
  for (const src of sourceBundle.stores) {
    storeFingerprints[src.path] = src.schema?.fingerprint || src.schema_fingerprint || null;
    if (src.importable === false || src.family === 'mempalace-chroma') {
      // Logical document parity only; physical UUIDs/seq/HNSW differ freely when content equal.
      const tgt = exportTargetStore(targetRoot, src.path, src.family, null);
      summary.chroma_verify_only++;
      const srcLogical = src.logical_canonical || computeChromaLogicalCanonical(src.tables || {});
      const tgtLogical = tgt.missing
        ? null
        : tgt.logical_canonical || computeChromaLogicalCanonical(tgt.tables || {});
      if (tgt.missing) {
        conflicts.push({
          store: src.path,
          family: src.family,
          table: 'logical_documents',
          pk: null,
          action: 'conflict',
          reason: 'chroma_missing_on_target',
          detail: `chroma store absent on target; import blocked (${src.blocker || 'API required'})`,
        });
        summary.conflict++;
      } else if (srcLogical.canonical_hash === tgtLogical.canonical_hash) {
        summary.chroma_logical_equal++;
        summary.noop++;
        ops.push({
          store: src.path,
          family: src.family,
          table: 'logical_documents',
          pk: ['*'],
          action: 'noop',
          reason: 'chroma_logical_equal',
          expected_target_hash: tgtLogical.canonical_hash,
          chroma_documents: srcLogical.documents,
        });
      } else {
        conflicts.push({
          store: src.path,
          family: src.family,
          table: 'logical_documents',
          pk: null,
          action: 'conflict',
          reason: 'chroma_logical_delta',
          detail: `logical chroma documents differ (src=${srcLogical.canonical_hash.slice(0, 12)} tgt=${tgtLogical.canonical_hash.slice(0, 12)}); ${src.blocker || 'MemPalace/Chroma owning API required'}; no SQL backing-index writes`,
          expected_target_hash: tgtLogical.canonical_hash,
        });
        summary.conflict++;
      }
      continue;
    }

    const base = mode === 'initial' ? null : baseByPath.get(src.path);
    const expectedFp = src.schema?.fingerprint || src.schema_fingerprint;
    const tgt = exportTargetStore(targetRoot, src.path, src.family, expectedFp);
    const tableNamesSet = new Set([
      ...Object.keys(src.tables),
      ...Object.keys(base?.tables || {}),
      ...Object.keys(tgt.tables || {}),
    ]);
    const ordered = [...tableNamesSet].sort((a, b) => {
      const oa = src.tables[a]?.order ?? base?.tables?.[a]?.order ?? tgt.tables?.[a]?.order ?? 999;
      const ob = src.tables[b]?.order ?? base?.tables?.[b]?.order ?? tgt.tables?.[b]?.order ?? 999;
      return oa - ob;
    });
    for (const tname of ordered) {
      const sTable = src.tables[tname];
      const bTable = base?.tables?.[tname];
      const tTable = tgt.tables?.[tname];
      if (!sTable && !tTable) continue;
      const spec = findSpec(src.family, tname);
      if (sTable?.skipMerge || spec?.skipMerge) continue;
      if (sTable?.archiveOnly || spec?.archiveOnly) continue; // never plan apply for archive-only tables
      // Row-policy: planner recomputes allowlist from payloads (do not trust archiveOnly flags alone).
      if (spec?.rowPolicy === 'plugin_state' || tname === 'plugin_state_entries') {
        for (const idx of [sTable, bTable, tTable]) {
          if (!idx?.rows) continue;
          for (const r of idx.rows) assertPluginStateRowApplicable(r.row);
        }
      }
      const mutable = !!(sTable?.mutable ?? bTable?.mutable ?? tTable?.mutable);
      const sIdx = sTable ? indexTable(sTable) : new Map();
      const bIdx = bTable ? indexTable(bTable) : new Map();
      const tIdx = tTable ? indexTable(tTable) : new Map();
      const pks = new Set([...sIdx.keys(), ...tIdx.keys()]);
      for (const key of pks) {
        let decision = threeWayRow(
          tname,
          mutable,
          bIdx.get(key),
          sIdx.get(key),
          tIdx.get(key),
          mode,
        );
        if (!decision) continue;
        const pk = (sIdx.get(key) || tIdx.get(key)).pk;
        // Explicit CAS preserve-target:
        // - initial: any shared conflict (prior semantics)
        // - three-way: ONLY mutable dual_edit (refuse immutable forks / source deletes / other reasons
        //   even when the resolution hashes match)
        if (decision.action === 'conflict') {
          const res = resolutionMap.get(resolutionKey(src.path, tname, pk));
          if (res) {
            const sHash = sIdx.get(key)?.hash;
            const tHash = tIdx.get(key)?.hash;
            const allowInitial = mode === 'initial';
            const allowThreeWayDualEdit =
              mode === 'three-way' && mutable === true && decision.reason === 'dual_edit';
            if (!allowInitial && !allowThreeWayDualEdit) {
              decision = {
                action: 'conflict',
                reason: 'resolution_refused_non_dual_edit',
                detail: `${tname}: preserve-target refused for three-way conflict reason=${decision.reason} mutable=${mutable}; only mutable dual_edit allowed`,
                expected_target_hash: tHash,
                original_conflict_reason: decision.reason,
              };
            } else if (sHash !== res.expected_source_hash || tHash !== res.expected_target_hash) {
              decision = {
                action: 'conflict',
                reason: 'resolution_hash_mismatch',
                detail: `${tname}: resolution hashes stale; refuse silent ignore`,
                expected_target_hash: tHash,
              };
            } else {
              decision = {
                action: 'preserve_target',
                reason: 'resolution_preserve_target',
                detail: res.reason,
                expected_target_hash: tHash,
              };
              summary.resolved_preserve++;
            }
          }
        }
        summary[decision.action] = (summary[decision.action] || 0) + 1;
        const entry = {
          store: src.path,
          family: src.family,
          table: tname,
          pk,
          mutable,
          schema_fingerprint: expectedFp,
          ...decision,
        };
        if (decision.action === 'conflict') conflicts.push(entry);
        else ops.push(entry);
      }
    }
  }

  const baseFiles = baselineBundle?.files || {};
  for (const [fpath, sFile] of Object.entries(sourceBundle.files)) {
    normalizeCanonicalFileRel(fpath);
    assertCanonicalFileRel(targetRoot, fpath);
    const abs = path.join(targetRoot, fpath);
    const bFile = baseFiles[fpath];
    let tHash = null;
    if (fs.existsSync(abs)) {
      if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`symlink rejected: ${fpath}`);
      tHash = sha256(fs.readFileSync(abs));
    }
    const sHash = sFile.sha256 || sFile.hash;
    const bHash = bFile?.sha256 || bFile?.hash || null;
    if (mode === 'initial') {
      if (!tHash) {
        summary.files_copy++;
        ops.push({
          store: 'files',
          table: 'file',
          pk: [fpath],
          action: 'insert',
          reason: 'initial_source_only',
          expected_target_hash: null,
          file: { path: fpath, content_base64: sFile.content_base64, sha256: sHash },
        });
      } else if (tHash === sHash) {
        summary.noop++;
        ops.push({
          store: 'files',
          table: 'file',
          pk: [fpath],
          action: 'noop',
          expected_target_hash: tHash,
        });
      } else {
        // Exact preserve-target resolution (same validator as row conflicts). Never auto-overwrite either file.
        let decision = {
          action: 'conflict',
          reason: 'initial_shared_conflict',
          expected_target_hash: tHash,
          detail: `file ${fpath}: initial mode never overwrites`,
        };
        const res = resolutionMap.get(resolutionKey('files', 'file', [fpath]));
        if (res) {
          if (sHash !== res.expected_source_hash || tHash !== res.expected_target_hash) {
            decision = {
              action: 'conflict',
              reason: 'resolution_hash_mismatch',
              detail: `file ${fpath}: resolution hashes stale; refuse silent ignore`,
              expected_target_hash: tHash,
            };
          } else {
            decision = {
              action: 'preserve_target',
              reason: 'resolution_preserve_target',
              detail: res.reason,
              expected_target_hash: tHash,
            };
            summary.resolved_preserve++;
          }
        }
        if (decision.action === 'conflict') {
          summary.conflict++;
          conflicts.push({
            store: 'files',
            table: 'file',
            pk: [fpath],
            ...decision,
          });
        } else {
          summary.preserve_target = (summary.preserve_target || 0) + 1;
          summary.files_preserve++;
          ops.push({
            store: 'files',
            table: 'file',
            pk: [fpath],
            action: 'preserve_target',
            reason: decision.reason,
            detail: decision.detail,
            expected_target_hash: tHash,
          });
        }
      }
      continue;
    }
    if (tHash && tHash === sHash) {
      summary.noop++;
      ops.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'noop',
        expected_target_hash: tHash,
      });
      continue;
    }
    if (!tHash) {
      summary.files_copy++;
      ops.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'insert',
        reason: 'source_only',
        expected_target_hash: null,
        file: { path: fpath, content_base64: sFile.content_base64, sha256: sHash },
      });
      continue;
    }
    if (!bHash) {
      summary.conflict++;
      conflicts.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'conflict',
        reason: 'missing_baseline',
        expected_target_hash: tHash,
        detail: `file ${fpath}: missing baseline`,
      });
      continue;
    }
    if (bHash === sHash && bHash !== tHash) {
      summary.files_preserve++;
      ops.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'preserve_target',
        expected_target_hash: tHash,
      });
    } else if (bHash === tHash && bHash !== sHash) {
      summary.files_copy++;
      ops.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'update',
        reason: 'source_edited',
        expected_target_hash: tHash,
        file: { path: fpath, content_base64: sFile.content_base64, sha256: sHash },
      });
    } else if (bHash !== sHash && bHash !== tHash && sHash !== tHash) {
      summary.conflict++;
      conflicts.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'conflict',
        reason: 'dual_edit',
        expected_target_hash: tHash,
        detail: `file ${fpath}: dual edit`,
      });
    } else {
      summary.noop++;
      ops.push({
        store: 'files',
        table: 'file',
        pk: [fpath],
        action: 'noop',
        expected_target_hash: tHash,
      });
    }
  }

  for (const abs of walkFiles(targetRoot)) {
    const rel = path.relative(targetRoot, abs).split(path.sep).join('/');
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    if (!FILE_INCLUDE_RE.some((re) => re.test(rel))) continue;
    if (sourceBundle.files[rel]) continue;
    summary.files_preserve++;
    ops.push({
      store: 'files',
      table: 'file',
      pk: [rel],
      action: 'preserve_target',
      reason: 'target_only',
      expected_target_hash: sha256(fs.readFileSync(abs)),
    });
  }

  return {
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    mode,
    consistency: CONSISTENCY_WARNING,
    planned_at: new Date().toISOString(),
    store_fingerprints: storeFingerprints,
    resolution: resolutionMan
      ? { path: resolutionMan.path || null, count: (resolutionMan.resolutions || []).length }
      : null,
    summary,
    conflicts,
    ops: ops.filter((o) => o.action === 'insert' || o.action === 'update'),
    preserve: ops.filter((o) => o.action === 'preserve_target' || o.action === 'noop'),
    ok: conflicts.length === 0,
  };
}

function findSpec(family, table) {
  return tableSpecs(family).find((t) => t.name === table);
}

function readPhysicalRow(db, def, pkTupleVals) {
  const where = def.pk.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
  return (
    db
      .prepare(`SELECT * FROM ${quoteIdent(def.name)} WHERE ${where}`)
      .get(...pkTupleVals.map(decodeValue)) || null
  );
}

function readPhysicalRowHash(db, def, pkTupleVals) {
  const row = readPhysicalRow(db, def, pkTupleVals);
  if (!row) return null;
  // Physical CAS for cleanup uses full row including local sequence counters.
  return payloadHash(rowPayload(row, []));
}

function readCanonicalRowHash(db, def, pkTupleVals) {
  const row = readPhysicalRow(db, def, pkTupleVals);
  if (!row) return null;
  return payloadHash(rowPayload(row, def.skipColumns || []));
}

function readRowHash(db, def, pkTupleVals) {
  return readCanonicalRowHash(db, def, pkTupleVals);
}

function insertRow(db, def, rowObj, { physical = false } = {}) {
  const row = decodeRow(rowObj);
  if (!physical) {
    for (const c of def.skipColumns || []) delete row[c];
  }
  const cols = Object.keys(row);
  const sql = `INSERT INTO ${quoteIdent(def.name)} (${cols.map(quoteIdent).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  db.prepare(sql).run(...cols.map((c) => row[c]));
}

function updateRow(db, def, rowObj) {
  const row = decodeRow(rowObj);
  for (const c of def.skipColumns || []) delete row[c];
  const nonPk = Object.keys(row).filter((c) => !def.pk.includes(c));
  if (!nonPk.length) return; // nothing to update
  const sets = nonPk.map((c) => `${quoteIdent(c)} = ?`).join(', ');
  const where = def.pk.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
  const info = db
    .prepare(`UPDATE ${quoteIdent(def.name)} SET ${sets} WHERE ${where}`)
    .run(...nonPk.map((c) => row[c]), ...def.pk.map((c) => row[c]));
  if (info.changes !== 1) {
    throw new Error(`UPDATE ${def.name} affected ${info.changes} rows; aborting`);
  }
}

function decodeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = decodeValue(v);
  return out;
}

function validatePlanStructure(plan, targetRoot, journalDir) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!plan || plan.tool !== 'canonical-state') throw new Error('plan tool mismatch');
  if (plan.tool_version !== TOOL_VERSION) {
    throw new Error(`plan tool_version ${plan.tool_version} != ${TOOL_VERSION}`);
  }
  if (!plan.ok) throw new Error('plan has conflicts; refusing apply');
  if (!Array.isArray(plan.ops)) throw new Error('plan missing ops');
  const paths = new Set();
  for (const op of plan.ops) {
    if (op.cleanup_control_state) {
      if (op.action !== 'delete') throw new Error('cleanup_control_state requires action=delete');
      if (!CONTROL_STATE_ARCHIVE_TABLES.includes(op.table)) {
        throw new Error(`cleanup_control_state refuses table ${op.table}`);
      }
      if (!op.family || op.family !== 'openclaw-state') {
        throw new Error('cleanup_control_state requires family=openclaw-state');
      }
      assertSafeRel(targetRoot, op.store);
      paths.add(op.store);
      if (!Array.isArray(op.pk)) throw new Error('cleanup delete missing pk');
      if (op.expected_target_hash == null)
        throw new Error('cleanup delete requires expected_target_hash');
      // Heads require TOCTOU reference guard: event at last_sequence (or explicit null absence).
      if (op.table === 'session_state_heads') {
        const ref = op.expected_last_sequence_event;
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
          throw new Error(
            'cleanup head requires expected_last_sequence_event object (forged/missing reference guard)',
          );
        }
        if (!('sequence' in ref) || !('dedupe_key' in ref) || !('physical_hash' in ref)) {
          throw new Error(
            'cleanup head expected_last_sequence_event must include sequence, dedupe_key, physical_hash (nulls allowed)',
          );
        }
      }
      continue;
    }
    if (!['insert', 'update'].includes(op.action))
      throw new Error(`invalid op action ${op.action}`);
    if (op.store === 'files') {
      if (!op.file?.path) throw new Error('file op missing path');
      const rel = normalizeCanonicalFileRel(op.file.path);
      if (rel !== String(op.file.path).split(/[\\/]/).join('/')) {
        throw new Error(`file path normalization mismatch ${op.file.path}`);
      }
      if (!Array.isArray(op.pk) || op.pk.length !== 1 || op.pk[0] !== rel) {
        throw new Error(`forged/mismatched file PK: op.pk must equal [file.path] for ${rel}`);
      }
      assertCanonicalFileRel(targetRoot, rel);
      paths.add(rel);
      const buf = Buffer.from(op.file.content_base64, 'base64');
      const h = sha256(buf);
      if (op.file.sha256 && op.file.sha256 !== h)
        throw new Error(`file payload hash mismatch ${rel}`);
      continue;
    }
    if (!op.family || !familyMeta(op.family)) throw new Error(`unknown family ${op.family}`);
    if (op.family === 'mempalace-chroma' || familyMeta(op.family)?.importable === false) {
      throw new Error(`refusing apply for non-importable family ${op.family}`);
    }
    const def = findSpec(op.family, op.table);
    if (!def || def.archiveOnly || def.skipMerge)
      throw new Error(`refusing apply for table ${op.table}`);
    assertSafeRel(targetRoot, op.store);
    paths.add(op.store);
    if (!op.row?.row) throw new Error(`op missing row payload ${op.table}`);
    const decodedPk = pkTuple(op.row.row, def.pk);
    if (pkKey(decodedPk) !== pkKey(op.pk)) {
      throw new Error(`forged/mismatched PK for ${op.table}: op.pk != row pk`);
    }
    if (def.rowPolicy === 'plugin_state' || op.table === 'plugin_state_entries') {
      assertPluginStateRowApplicable(op.row.row);
    }
    const encodedHash = payloadHash(rowPayload(op.row.row, def.skipColumns || []));
    if (op.row.hash && op.row.hash !== encodedHash) {
      throw new Error(`row payload hash mismatch ${op.table}`);
    }
    const expectedFp = op.schema_fingerprint || plan.store_fingerprints?.[op.store];
    if (!expectedFp) throw new Error(`plan missing schema_fingerprint for ${op.store}`);
  }
  // Journal path: if under targetRoot, full ancestor symlink checks; else only the leaf
  // (do not walk into OS symlinks like /var → /private/var).
  const journalAbs = path.resolve(journalDir);
  const targetAbs = path.resolve(targetRoot);
  if (journalAbs === targetAbs || journalAbs.startsWith(targetAbs + path.sep)) {
    assertSafeRel(targetRoot, path.relative(targetRoot, journalAbs));
  } else if (fs.existsSync(journalAbs) && fs.lstatSync(journalAbs).isSymbolicLink()) {
    throw new Error(`symlink rejected in journal path: ${journalAbs}`);
  }
  return { paths: [...paths] };
}

function validateStoreSchemaInTx(db, family, storePath, expectedFp) {
  const names = tableNames(db);
  classifyTables(family, names);
  const allSpecs = tableSpecs(family).filter(
    (t) => names.includes(t.name) && familyMeta(family).canonical.includes(t.name),
  );
  const fpTables = allSpecs.map((t) => t.name);
  if (names.includes('schema_meta') && !fpTables.includes('schema_meta'))
    fpTables.push('schema_meta');
  const fp = schemaFingerprint(db, fpTables);
  if (fp.fingerprint !== expectedFp) {
    throw new Error(
      `schema fingerprint changed since plan for ${storePath}: ${fp.fingerprint} != ${expectedFp}`,
    );
  }
  return fp;
}

function listFkChildren(db, parentTable, pkCols, pkVals) {
  const children = [];
  for (const child of tableNames(db)) {
    const fks = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(child)})`).all();
    const matching = fks.filter((f) => f.table === parentTable);
    if (!matching.length) continue;
    // Group by id (one FK constraint may have multiple columns)
    const byId = new Map();
    for (const f of matching) {
      if (!byId.has(f.id)) byId.set(f.id, []);
      byId.get(f.id).push(f);
    }
    for (const cols of byId.values()) {
      const parentMap = Object.fromEntries(pkCols.map((c, i) => [c, pkVals[i]]));
      const whereParts = [];
      const binds = [];
      let ok = true;
      for (const f of cols) {
        if (!(f.to in parentMap)) {
          ok = false;
          break;
        }
        whereParts.push(`${quoteIdent(f.from)} = ?`);
        binds.push(parentMap[f.to]);
      }
      if (!ok || !whereParts.length) continue;
      // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
      const childDef = null; // pk unknown; select *
      const rows = db
        .prepare(`SELECT * FROM ${quoteIdent(child)} WHERE ${whereParts.join(' AND ')}`)
        .all(...binds);
      for (const row of rows) {
        children.push({ table: child, row });
      }
    }
  }
  return children;
}

function applyPlan(plan, targetRoot, { dryRun = false, journalDir = null } = {}) {
  targetRoot = normalizeRoot(targetRoot);
  if (!plan.ok) {
    return {
      applied: false,
      dry_run: dryRun,
      error: 'plan has conflicts; refusing apply',
      conflict_count: (plan.conflicts || []).length,
      inserts: 0,
      updates: 0,
    };
  }
  if (dryRun) {
    return {
      applied: false,
      dry_run: true,
      inserts: plan.ops.filter((o) => o.action === 'insert').length,
      updates: plan.ops.filter((o) => o.action === 'update').length,
      deletes: plan.ops.filter((o) => o.action === 'delete' && o.cleanup_control_state).length,
      preserves: (plan.preserve || []).length,
      target_unchanged: true,
    };
  }

  const batchId = `batch-${Date.now()}-${process.pid}`;
  const journal = journalDir || path.join(targetRoot, '.canonical-state-journal', batchId);
  // Validate before creating journal artifacts so forged file ops leave no mutations.
  validatePlanStructure(plan, targetRoot, journal);
  ensureDir(journal, 0o700);

  const ledger = {
    batch_id: batchId,
    started_at: new Date().toISOString(),
    mode: plan.mode || 'three-way',
    tool_version: TOOL_VERSION,
    stores: {},
    completed_stores: [],
    failed_store: null,
    status: 'running',
  };
  writeJson(path.join(journal, 'ledger.json'), ledger);

  const byStore = new Map();
  for (const op of plan.ops) {
    if (op.store === 'files') continue;
    if (!byStore.has(op.store)) byStore.set(op.store, []);
    byStore.get(op.store).push(op);
  }

  let inserts = 0;
  let updates = 0;
  let deletes = 0;
  let pendingInserts = 0;
  let pendingUpdates = 0;
  let pendingDeletes = 0;

  try {
    for (const [storePath, ops] of byStore) {
      const abs = assertSafeRel(targetRoot, storePath);
      if (!fs.existsSync(abs)) throw new Error(`target database missing: ${storePath}`);
      const family = ops[0].family;
      const expectedFp = ops[0].schema_fingerprint || plan.store_fingerprints?.[storePath];
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const storeJournalPath = path.join(journal, 'stores', hexRel(storePath) + '.json');
      ledger.stores[storePath] = { status: 'pending', family };
      writeJson(path.join(journal, 'ledger.json'), ledger);

      const db = new DatabaseSync(abs);
      db.exec('PRAGMA foreign_keys=ON');
      db.exec('BEGIN IMMEDIATE');
      const images = [];
      let sqliteCommitted = false;
      pendingInserts = 0;
      pendingUpdates = 0;
      pendingDeletes = 0;
      try {
        validateStoreSchemaInTx(db, family, storePath, expectedFp);
        // Cleanup deletes: heads → events → links; otherwise TABLE_SPECS order.
        ops.sort((a, b) => {
          if (a.cleanup_control_state || b.cleanup_control_state) {
            const rank = (o) =>
              !o.cleanup_control_state
                ? 50
                : o.table === 'session_state_heads'
                  ? 0
                  : o.table === 'session_state_events'
                    ? 1
                    : o.table === 'session_upstream_links'
                      ? 2
                      : 9;
            const d = rank(a) - rank(b);
            if (d) return d;
          }
          const oa = findSpec(family, a.table)?.order ?? 500;
          const ob = findSpec(family, b.table)?.order ?? 500;
          return oa - ob;
        });
        const cleanupDeletingHeadKeys = new Set(
          ops
            .filter((o) => o.cleanup_control_state && o.table === 'session_state_heads')
            .map((o) => pkKey(o.pk)),
        );
        for (const op of ops) {
          const def = findSpec(family, op.table);
          if (op.cleanup_control_state) {
            if (!def || !CONTROL_STATE_ARCHIVE_TABLES.includes(op.table)) {
              throw new Error(`refusing cleanup for table ${op.table}`);
            }
            const beforePhysical = readPhysicalRow(db, def, op.pk);
            const current = beforePhysical ? payloadHash(rowPayload(beforePhysical, [])) : null;
            const expected = op.expected_target_hash ?? null;
            // Idempotent replay: desired end-state is absent.
            if (current === null) {
              images.push({
                action: 'delete',
                cleanup_control_state: true,
                table: op.table,
                pk: op.pk,
                before_hash: null,
                after_hash: null,
                before: null,
                already_absent: true,
              });
              continue;
            }
            if (current !== expected) {
              throw new Error(
                `CAS failed cleanup ${storePath}::${op.table} pk=${JSON.stringify(op.pk)}: expected ${expected} got ${current}`,
              );
            }
            // Heads: CAS the last_sequence event reference under the same BEGIN IMMEDIATE.
            if (op.table === 'session_state_heads') {
              assertCleanupHeadReferenceCas(db, beforePhysical, op.expected_last_sequence_event);
            }
            // Fail closed if FK children or watch-cursor deps appear after plan.
            const dep = assertCleanupRowDependenciesClear(db, op.table, beforePhysical, {
              deletingPks: cleanupDeletingHeadKeys,
            });
            if (!dep.ok) {
              throw new Error(
                `cleanup dependency fail-closed ${op.table}: ${dep.blockers.join('; ')}`,
              );
            }
            const where = def.pk.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
            const info = db
              .prepare(`DELETE FROM ${quoteIdent(def.name)} WHERE ${where}`)
              .run(...op.pk.map(decodeValue));
            if (info.changes !== 1)
              throw new Error(`cleanup DELETE ${op.table} changes=${info.changes}`);
            images.push({
              action: 'delete',
              cleanup_control_state: true,
              table: op.table,
              pk: op.pk,
              before_hash: current,
              after_hash: null,
              before: { pk: op.pk, hash: current, row: rowPayload(beforePhysical, []) },
              expected_last_sequence_event: op.expected_last_sequence_event || null,
            });
            pendingDeletes++;
            continue;
          }
          if (!def || def.archiveOnly || def.skipMerge)
            throw new Error(`refusing apply for ${op.table}`);
          if (def.rowPolicy === 'plugin_state' || op.table === 'plugin_state_entries') {
            assertPluginStateRowApplicable(op.row.row);
          }
          const decodedPk = pkTuple(op.row.row, def.pk);
          if (pkKey(decodedPk) !== pkKey(op.pk))
            throw new Error(`PK mismatch under tx ${op.table}`);
          const current = readRowHash(db, def, op.pk);
          const expected = op.expected_target_hash ?? null;
          if (current !== expected) {
            throw new Error(
              `CAS failed ${storePath}::${op.table} pk=${JSON.stringify(op.pk)}: expected ${expected} got ${current}`,
            );
          }
          if (op.action === 'insert') {
            if (current !== null) throw new Error(`CAS insert but row exists ${op.table}`);
            insertRow(db, def, op.row.row);
            const after = readRowHash(db, def, op.pk);
            images.push({
              action: 'insert',
              table: op.table,
              pk: op.pk,
              before_hash: null,
              after_hash: after,
              before: null,
            });
            pendingInserts++;
          } else if (op.action === 'update') {
            if (current === null) throw new Error(`CAS update but row missing ${op.table}`);
            const beforeRow = op.before || null;
            updateRow(db, def, op.row.row);
            const after = readRowHash(db, def, op.pk);
            images.push({
              action: 'update',
              table: op.table,
              pk: op.pk,
              before_hash: current,
              after_hash: after,
              before: beforeRow,
            });
            pendingUpdates++;
          } else {
            throw new Error(`unknown op ${op.action}`);
          }
        }
        // Durable precommit intent BEFORE SQLite COMMIT (crash window → pending_commit)
        writeJson(storeJournalPath, {
          store: storePath,
          family,
          status: 'pending_commit',
          expected_schema_fingerprint: expectedFp,
          images,
        });
        ledger.stores[storePath] = { status: 'pending_commit', family };
        writeJson(path.join(journal, 'ledger.json'), ledger);

        db.exec('COMMIT');
        sqliteCommitted = true;
        // Only count rows after successful COMMIT (rolled-back attempts stay uncounted)
        inserts += pendingInserts;
        updates += pendingUpdates;
        deletes += pendingDeletes;
        pendingInserts = 0;
        pendingUpdates = 0;
        pendingDeletes = 0;

        const committed = readJson(storeJournalPath);
        committed.status = 'committed';
        writeJson(storeJournalPath, committed);
        ledger.stores[storePath] = { status: 'committed', family };
        ledger.completed_stores.push(storePath);
        writeJson(path.join(journal, 'ledger.json'), ledger);
      } catch (e) {
        if (!sqliteCommitted) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
          // Rolled back: do not count attempted inserts/updates/deletes as committed
          pendingInserts = 0;
          pendingUpdates = 0;
          pendingDeletes = 0;
        }
        // Never claim this store in completed_stores on failure. If COMMIT landed but
        // ledger finalize failed, leave pending_commit/uncertain for recovery — never silent skip.
        if (
          sqliteCommitted ||
          (fs.existsSync(storeJournalPath) &&
            readJson(storeJournalPath).status === 'pending_commit')
        ) {
          const sj = readJson(storeJournalPath);
          sj.status = sqliteCommitted ? 'committed' : 'uncertain';
          sj.error = String(e.message || e);
          writeJson(storeJournalPath, sj);
          ledger.stores[storePath] = { status: sj.status, family, error: String(e.message || e) };
          if (sqliteCommitted && !ledger.completed_stores.includes(storePath)) {
            ledger.completed_stores.push(storePath);
          }
        } else {
          ledger.stores[storePath] = { status: 'failed', family, error: String(e.message || e) };
        }
        ledger.failed_store = storePath;
        ledger.status = 'failed';
        ledger.error = String(e.message || e);
        ledger.finished_at = new Date().toISOString();
        writeJson(path.join(journal, 'ledger.json'), ledger);
        throw e;
      } finally {
        try {
          db.close();
        } catch {
          /* ignore */
        }
      }
    }

    for (const op of plan.ops.filter((o) => o.store === 'files')) {
      const rel = normalizeCanonicalFileRel(op.file.path);
      if (!Array.isArray(op.pk) || op.pk.length !== 1 || op.pk[0] !== rel) {
        throw new Error(`forged/mismatched file PK under apply for ${rel}`);
      }
      const abs = assertCanonicalFileRel(targetRoot, rel);
      let current = null;
      if (fs.existsSync(abs)) {
        if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`symlink rejected: ${rel}`);
        current = sha256(fs.readFileSync(abs));
      }
      if (current !== (op.expected_target_hash ?? null)) {
        throw new Error(
          `CAS failed file ${rel}: expected ${op.expected_target_hash} got ${current}`,
        );
      }
      const fileKey = hexRel(rel);
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const intentPath = path.join(journal, 'files', fileKey + '.intent.json');
      ensureDir(path.dirname(intentPath), 0o700);
      const payload = Buffer.from(op.file.content_base64, 'base64');
      const afterHash = sha256(payload);
      writeJson(intentPath, {
        status: 'pending_commit',
        action: op.action,
        path: rel,
        before_hash: current,
        after_hash: afterHash,
      });
      if (op.action === 'update' && current) {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        const bak = path.join(journal, 'files', fileKey + '.before');
        fs.copyFileSync(abs, bak);
        fs.chmodSync(bak, 0o600);
      }
      ensureDir(path.dirname(abs), 0o700);
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const tmp = abs + `.canonical-state.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, abs);
      fs.chmodSync(abs, 0o600);
      writeJson(intentPath, {
        status: 'committed',
        action: op.action,
        path: rel,
        before_hash: current,
        after_hash: afterHash,
      });
      if (op.action === 'insert') inserts++;
      else updates++;
    }

    ledger.status = 'committed';
    ledger.finished_at = new Date().toISOString();
    writeJson(path.join(journal, 'ledger.json'), ledger);
    return {
      applied: true,
      dry_run: false,
      inserts,
      updates,
      deletes,
      preserves: (plan.preserve || []).length,
      journal,
      completed_stores: ledger.completed_stores,
      store_statuses: ledger.stores,
      status: ledger.status,
    };
  } catch (e) {
    return {
      applied: false,
      dry_run: false,
      error: String(e.message || e),
      inserts,
      updates,
      deletes,
      journal,
      completed_stores: ledger.completed_stores,
      store_statuses: ledger.stores,
      failed_store: ledger.failed_store,
      status: 'failed',
      recovery:
        'CAS-rollback completed/uncertain stores via `node canonical-state.mjs rollback --journal <dir> --target-root <t>` (refuses if after_hash drifted or later FK children appeared). Source unchanged.',
    };
  }
}

function batchInsertedSet(images) {
  const set = new Set();
  for (const im of images) {
    if (im.action === 'insert') set.add(`${im.table}::${pkKey(im.pk)}`);
  }
  return set;
}

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
function childRowPkGuess(db, table, row) {
  // Prefer known TABLE_SPECS pk; else use all columns as identity fingerprint
  for (const specs of Object.values(TABLE_SPECS)) {
    const def = specs.find((t) => t.name === table);
    if (def) return { def, pk: def.pk.map((c) => row[c]) };
  }
  return { def: null, pk: null, fingerprint: payloadHash(rowPayload(row)) };
}

function rollbackStoreImages(db, family, images) {
  const inserted = batchInsertedSet(images);
  // Reverse dependency order (higher order first for deletes of children).
  // Cleanup restores reverse of apply: links → events → heads.
  const ordered = [...images].sort((a, b) => {
    if (a.cleanup_control_state || b.cleanup_control_state) {
      const rank = (o) =>
        !o.cleanup_control_state
          ? 50
          : o.table === 'session_upstream_links'
            ? 0
            : o.table === 'session_state_events'
              ? 1
              : o.table === 'session_state_heads'
                ? 2
                : 9;
      const d = rank(a) - rank(b);
      if (d) return d;
    }
    const oa = findSpec(family, a.table)?.order ?? 500;
    const ob = findSpec(family, b.table)?.order ?? 500;
    return ob - oa;
  });
  db.exec('PRAGMA foreign_keys=OFF');
  db.exec('PRAGMA defer_foreign_keys=ON');
  for (const bi of ordered) {
    const def = findSpec(family, bi.table);
    if (!def) throw new Error(`rollback missing spec ${bi.table}`);
    const current = readRowHash(db, def, bi.pk);
    if (current !== bi.after_hash) {
      throw new Error(
        `rollback CAS failed ${bi.table} pk=${JSON.stringify(bi.pk)}: current ${current} != after_hash ${bi.after_hash} (subsequent edit)`,
      );
    }
    if (bi.action === 'insert') {
      const kids = listFkChildren(db, bi.table, def.pk, bi.pk.map(decodeValue));
      for (const kid of kids) {
        const guess = childRowPkGuess(db, kid.table, kid.row);
        if (guess.def) {
          const k = `${kid.table}::${pkKey(guess.pk)}`;
          if (!inserted.has(k)) {
            throw new Error(
              `rollback refused: ${bi.table} acquired later FK child ${kid.table} not in batch`,
            );
          }
          // child in batch must still match its after_hash (checked when we reach it)
        } else {
          throw new Error(
            `rollback refused: unknown child table ${kid.table} references ${bi.table}`,
          );
        }
      }
      const where = def.pk.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
      const info = db
        .prepare(`DELETE FROM ${quoteIdent(bi.table)} WHERE ${where}`)
        .run(...bi.pk.map(decodeValue));
      if (info.changes !== 1)
        throw new Error(`rollback DELETE ${bi.table} changes=${info.changes}`);
    } else if (bi.action === 'update') {
      if (!bi.before) throw new Error(`rollback update missing before-image ${bi.table}`);
      updateRow(db, def, bi.before.row);
      const restored = readRowHash(db, def, bi.pk);
      if (restored !== bi.before_hash) {
        throw new Error(`rollback restore hash mismatch ${bi.table}`);
      }
    } else if (bi.action === 'delete' && bi.cleanup_control_state) {
      if (bi.already_absent || !bi.before?.row) {
        // Idempotent no-op image — nothing to restore.
        continue;
      }
      // Restore exact physical row (including local sequence); never reset sqlite_sequence.
      insertRow(db, def, bi.before.row, { physical: true });
      const restored = readPhysicalRowHash(db, def, bi.pk);
      if (restored !== bi.before_hash) {
        throw new Error(`rollback cleanup restore hash mismatch ${bi.table}`);
      }
    } else {
      throw new Error(`rollback unsupported action ${bi.action}`);
    }
  }
  assertForeignKeyCheck(db, 'rollback-batch');
  db.exec('PRAGMA foreign_keys=ON');
}

function rollbackJournal(journalDir, targetRoot) {
  targetRoot = normalizeRoot(targetRoot);
  const ledger = readJson(path.join(journalDir, 'ledger.json'));
  const restored = [];
  const refused = [];
  const storeEntries = [];

  // Prefer per-store journal files; include committed + pending_commit + uncertain (never silent skip)
  const storesDir = path.join(journalDir, 'stores');
  if (fs.existsSync(storesDir)) {
    for (const f of fs.readdirSync(storesDir)) {
      if (!f.endsWith('.json')) continue;
      const img = readJson(path.join(storesDir, f));
      storeEntries.push(img);
    }
  }
  // Also honor ledger.completed_stores order when present
  storeEntries.sort((a, b) => {
    const ia = (ledger.completed_stores || []).indexOf(a.store);
    const ib = (ledger.completed_stores || []).indexOf(b.store);
    return (ib === -1 ? -1 : ib) - (ia === -1 ? -1 : ia);
  });

  for (const img of storeEntries) {
    if (!['committed', 'pending_commit', 'uncertain'].includes(img.status)) continue;
    if (!img.images?.length && img.before_images) {
      // legacy journal shape unsupported for safe rollback
      throw new Error(
        `journal store ${img.store} missing after_hash images; refuse unsafe legacy rollback`,
      );
    }
    const abs = assertSafeRel(targetRoot, img.store);
    const db = new DatabaseSync(abs);
    db.exec('BEGIN IMMEDIATE');
    try {
      rollbackStoreImages(db, img.family, img.images);
      db.exec('COMMIT');
      img.status = 'rolled_back';
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      writeJson(path.join(storesDir, hexRel(img.store) + '.json'), img);
      if (ledger.stores?.[img.store]) ledger.stores[img.store].status = 'rolled_back';
      restored.push(img.store);
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      refused.push({ store: img.store, error: String(e.message || e) });
      throw e;
    } finally {
      db.close();
    }
  }

  const filesDir = path.join(journalDir, 'files');
  if (fs.existsSync(filesDir)) {
    for (const f of fs.readdirSync(filesDir)) {
      if (!f.endsWith('.intent.json')) continue;
      const intent = readJson(path.join(filesDir, f));
      if (!['committed', 'pending_commit'].includes(intent.status)) continue;
      const rel = intent.path;
      const abs = assertSafeRel(targetRoot, rel);
      if (!fs.existsSync(abs)) {
        if (intent.action === 'insert') {
          intent.status = 'rolled_back';
          writeJson(path.join(filesDir, f), intent);
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          restored.push('file:' + rel);
          continue;
        }
        throw new Error(`rollback file missing: ${rel}`);
      }
      if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`symlink rejected: ${rel}`);
      const current = sha256(fs.readFileSync(abs));
      if (current !== intent.after_hash) {
        throw new Error(`rollback file CAS failed ${rel}: current != after_hash (subsequent edit)`);
      }
      if (intent.action === 'insert') {
        fs.unlinkSync(abs);
      } else if (intent.action === 'update') {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        const bak = path.join(filesDir, hexRel(rel) + '.before');
        if (!fs.existsSync(bak)) throw new Error(`missing file before-image ${rel}`);
        fs.copyFileSync(bak, abs);
        fs.chmodSync(abs, 0o600);
      }
      intent.status = 'rolled_back';
      writeJson(path.join(filesDir, f), intent);
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      restored.push('file:' + rel);
    }
  }

  ledger.status = refused.length ? 'rollback_failed' : 'rolled_back';
  ledger.restored = restored;
  ledger.refused = refused;
  ledger.finished_at = new Date().toISOString();
  writeJson(path.join(journalDir, 'ledger.json'), ledger);
  return { ok: refused.length === 0, restored, refused, journal: journalDir };
}

function assertForeignKeyCheck(db, label) {
  // db.exec discards rows; must prepare().all()
  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length) {
    throw new Error(
      `foreign_key_check failed for ${label}: ${violations.length} violation(s) e.g. ${JSON.stringify(violations[0])}`,
    );
  }
}

function loadBundleSchemaOnly(bundleDir) {
  const manifest = readJson(path.join(bundleDir, 'manifest.json'));
  if (manifest.tool_version !== TOOL_VERSION) {
    throw new Error(
      `unsupported bundle tool_version ${manifest.tool_version}; expected ${TOOL_VERSION}`,
    );
  }
  const stores = [];
  for (const s of manifest.stores) {
    const meta = readJson(path.join(bundleDir, 'stores', s.id, 'meta.json'));
    stores.push({
      ...meta,
      id: s.id,
      path: s.path,
      family: s.family,
      schema_fingerprint: s.schema_fingerprint,
      tables: {}, // intentionally empty — schema-only never loads row files
      ddl_by_table: meta.ddl_by_table || {},
    });
  }
  return { manifest, stores, files: {} };
}

function materializeBundle(bundleDir, outRoot, { schemaOnly = false } = {}) {
  if (fs.existsSync(outRoot) && fs.readdirSync(outRoot).length) {
    throw new Error(
      'materialize requires a new or empty isolated destination; refusing existing data',
    );
  }
  const bundle = schemaOnly ? loadBundleSchemaOnly(bundleDir) : loadBundle(bundleDir);
  ensureDir(outRoot, 0o700);
  const created = [];
  for (const store of bundle.stores) {
    const isChroma = store.family === 'mempalace-chroma';
    const abs = assertSafeRel(outRoot, store.path);
    ensureDir(path.dirname(abs), 0o700);
    if (fs.existsSync(abs)) throw new Error(`materialize refuses overwrite existing ${store.path}`);
    const db = new DatabaseSync(abs);
    // Live Chroma DDL REFERENCES collection(id) (singular) — keep FKs off for chroma clones.
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      // One atomic logical store, rather than a disk sync for every row.
      db.exec('BEGIN IMMEDIATE');
      const ddlNames = new Set([
        ...Object.keys(store.ddl_by_table || {}),
        ...Object.keys(store.tables || {}),
      ]);
      // Prefer TABLE_SPECS order; include any extra DDL keys (e.g. schema_meta)
      const ordered = [
        ...tableSpecs(store.family)
          .filter((t) => ddlNames.has(t.name))
          .sort((a, b) => a.order - b.order),
      ];
      for (const name of [...ddlNames].sort()) {
        if (!ordered.some((d) => d.name === name))
          ordered.push({ name, pk: ['rowid'], order: 9999 });
      }
      for (const def of ordered) {
        const ddl = store.ddl_by_table?.[def.name] || store.tables[def.name]?.ddl;
        if (!ddl) {
          if (def.archiveOnly || schemaOnly) continue;
          throw new Error(`materialize missing DDL for ${store.path}::${def.name}`);
        }
        if (!/^CREATE\s+TABLE\s/i.test(ddl.trim()))
          throw new Error(`unsupported materialize DDL for ${def.name}`);
        db.prepare(ddl).run();
      }
      if (!schemaOnly) {
        // Insert with FKs off, then validate via PRAGMA foreign_key_check (exec discards rows!).
        // Chroma stays unchecked (live DDL references singular collection; no HNSW semantics).
        // Only canonical tables/ rows — archive/ never materializes into a runtime queue.
        for (const def of tableSpecs(store.family).sort((a, b) => a.order - b.order)) {
          if (def.archiveOnly || def.skipMerge) continue;
          const table = store.tables[def.name];
          if (!table) continue;
          for (const r of table.rows || []) {
            if (def.rowPolicy === 'plugin_state' || def.name === 'plugin_state_entries') {
              assertPluginStateRowApplicable(r.row);
            }
            insertRow(db, def, r.row);
          }
        }
        if (!isChroma) {
          assertForeignKeyCheck(db, store.path);
        }
      }
      db.exec('COMMIT');
      if (!isChroma) db.exec('PRAGMA foreign_keys=ON');
      created.push(store.path);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* transaction may already have ended */
      }
      throw error;
    } finally {
      db.close();
    }
    try {
      fs.chmodSync(abs, 0o600);
    } catch {
      /* ignore */
    }
  }
  if (!schemaOnly) {
    for (const [fpath, file] of Object.entries(bundle.files)) {
      const rel = normalizeCanonicalFileRel(fpath);
      const abs = assertCanonicalFileRel(outRoot, rel);
      ensureDir(path.dirname(abs), 0o700);
      fs.writeFileSync(abs, Buffer.from(file.content_base64, 'base64'), { mode: 0o600 });
    }
  }
  return {
    ok: true,
    out: outRoot,
    schema_only: !!schemaOnly,
    stores: created,
    files: schemaOnly ? 0 : Object.keys(bundle.files).length,
    note: schemaOnly
      ? 'Schema-only materialize from verified DDL in meta.json; row files not read. Chroma FKs left off (live DDL references collection singular); no HNSW/index semantics.'
      : 'Logical materialize from verified DDL+rows only; not a raw SQLite copy. Chroma clones keep FKs off and have no HNSW/index semantics; never apply chroma backing rows to a live palace.',
  };
}

function writeStdoutLine(obj) {
  // Backpressure-safe: synchronous write to fd 1 (never buffer entire stream)
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const bytes = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  for (let offset = 0; offset < bytes.length; )
    offset += fs.writeSync(1, bytes, offset, bytes.length - offset);
}

function logStderr(msg) {
  process.stderr.write(`canonical-state: ${msg}\n`);
}

function exportStream(root, label = 'source') {
  root = normalizeRoot(root);
  // Refuse unknown paths/namespaces before any begin/row payload leaves the process.
  const pre = preflightLayout(root);
  if (!pre.ok) {
    throw new Error(`preflight failed before export-stream: ${pre.errors.join('; ')}`);
  }
  writeStdoutLine({
    type: 'begin',
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    label,
    consistency: CONSISTENCY_WARNING,
    exported_at: new Date().toISOString(),
    preflight_stores: pre.stores.length,
    preflight_coordination_excluded: pre.coordination_excluded.length,
  });
  let storeCount = 0;
  let tableCount = 0;
  let rowCount = 0;
  let fileCount = 0;
  for (const rel of discoverSqlitePaths(root)) {
    const abs = assertSafeRel(root, rel);
    const db = openReadTx(abs);
    try {
      const names = tableNames(db);
      const family = detectFamily(rel, db);
      if (family === 'unknown')
        throw new Error(`unknown schema family for ${rel}; refusing export`);
      const classified = classifyTables(family, names);
      const specs = tableSpecs(family)
        .filter((t) => names.includes(t.name) && classified.canonical.has(t.name))
        .sort((a, b) => a.order - b.order);
      const fpTables = specs.map((t) => t.name);
      if (names.includes('schema_meta') && !fpTables.includes('schema_meta'))
        fpTables.push('schema_meta');
      const fp = schemaFingerprint(db, fpTables);
      const ddl_by_table = {};
      for (const def of specs) {
        const sql = tableSql(db, def.name);
        if (sql) ddl_by_table[def.name] = sql;
      }
      // Always retain schema_meta DDL for schema-only empty clones / fingerprint match
      if (names.includes('schema_meta') && !ddl_by_table.schema_meta) {
        const sql = tableSql(db, 'schema_meta');
        if (sql) ddl_by_table.schema_meta = sql;
      }
      let plugin_state_namespaces = null;
      if (names.includes('plugin_state_entries') && family === 'openclaw-state') {
        plugin_state_namespaces = [];
        const grouped = db
          .prepare(
            `SELECT plugin_id, namespace, COUNT(*) AS rows FROM plugin_state_entries GROUP BY plugin_id, namespace ORDER BY plugin_id, namespace`,
          )
          .all();
        for (const d of grouped) {
          const cls = classifyPluginStateRow(d.plugin_id, d.namespace);
          plugin_state_namespaces.push({
            plugin_id: cls.plugin_id,
            namespace: cls.namespace,
            class: cls.class,
            rows: d.rows,
          });
        }
      }
      writeStdoutLine({
        type: 'store',
        path: rel,
        family,
        schema: fp,
        importable: classified.importable,
        blocker: classified.blocker,
        ddl_by_table,
        plugin_state_namespaces,
        exported_at: new Date().toISOString(),
      });
      storeCount++;
      logStderr(`store ${rel} family=${family} tables=${specs.length}`);
      for (const def of specs) {
        const exportDef = effectiveExportDef(def);
        const shell = tableMetaShell(db, exportDef);
        if (!shell) continue;
        if (exportDef.rowPolicy === 'plugin_state') {
          for (const slice of [
            { archiveOnly: false, want: 'canonical' },
            { archiveOnly: true, want: 'archive' },
          ]) {
            writeStdoutLine({
              type: 'table',
              path: rel,
              ...shell,
              archiveOnly: slice.archiveOnly,
              rowPolicy: 'plugin_state',
            });
            tableCount++;
            const seen = new Set();
            let n = 0;
            const stmt = db.prepare(`SELECT * FROM ${quoteIdent(exportDef.name)}`);
            for (const row of stmt.iterate()) {
              const item = encodeExportedRow(exportDef, row);
              const key = pkKey(item.pk);
              if (seen.has(key)) throw new Error(`${exportDef.name}: duplicate logical pk ${key}`);
              seen.add(key);
              const cls = classifyPluginStateRow(item.row.plugin_id, item.row.namespace);
              if (cls.class !== slice.want) continue;
              writeStdoutLine({
                type: 'row',
                path: rel,
                table: exportDef.name,
                pk: item.pk,
                hash: item.hash,
                row: item.row,
              });
              n++;
              rowCount++;
            }
            writeStdoutLine({ type: 'table_end', path: rel, table: exportDef.name, row_count: n });
            logStderr(`table ${rel}::${exportDef.name} class=${slice.want} rows=${n}`);
          }
          continue;
        }
        writeStdoutLine({
          type: 'table',
          path: rel,
          ...shell,
        });
        tableCount++;
        const seen = new Set();
        let n = 0;
        const stmt = db.prepare(`SELECT * FROM ${quoteIdent(exportDef.name)}`);
        for (const row of stmt.iterate()) {
          const item = encodeExportedRow(exportDef, row);
          const key = pkKey(item.pk);
          if (seen.has(key)) throw new Error(`${exportDef.name}: duplicate logical pk ${key}`);
          seen.add(key);
          writeStdoutLine({
            type: 'row',
            path: rel,
            table: exportDef.name,
            pk: item.pk,
            hash: item.hash,
            row: item.row,
          });
          n++;
          rowCount++;
        }
        writeStdoutLine({ type: 'table_end', path: rel, table: exportDef.name, row_count: n });
        logStderr(`table ${rel}::${exportDef.name} rows=${n}`);
      }
      writeStdoutLine({ type: 'store_end', path: rel, family });
    } finally {
      closeReadTx(db);
    }
  }
  for (const abs of walkFiles(root)) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    if (!FILE_INCLUDE_RE.some((re) => re.test(rel))) continue;
    if (/\.(sqlite3?|db)(-wal|-shm|-journal)?$/i.test(rel)) continue;
    assertSafeRel(root, rel);
    const read = stableFileRead(abs);
    if (!read.stable) throw new Error(`unstable file read: ${rel}; re-run export`);
    writeStdoutLine({
      type: 'file',
      path: rel,
      bytes: read.bytes,
      sha256: read.sha256,
      content_base64: read.buf.toString('base64'),
    });
    fileCount++;
    logStderr(`file ${rel} bytes=${read.bytes}`);
  }
  writeStdoutLine({
    type: 'end',
    stores: storeCount,
    tables: tableCount,
    rows: rowCount,
    files: fileCount,
  });
  logStderr(
    `export-stream complete stores=${storeCount} tables=${tableCount} rows=${rowCount} files=${fileCount}`,
  );
  return { ok: true, stores: storeCount, tables: tableCount, rows: rowCount, files: fileCount };
}

function receiveStream(outDir, { inputFd = 0 } = {}) {
  // Sync line reader from stdin (or fd) — never loads the whole stream into one buffer.
  // Tables land as metadata JSON + rows.jsonl (no giant rows[] JS string).
  ensureDir(outDir, 0o700);
  let begin = null;
  const stores = [];
  const filesMeta = [];
  let curStore = null;
  let curTable = null;
  let rowsFd = null;
  let tableDir = null;
  let tableRows = 0;
  let summary = null;

  function closeTable(finalizeMeta = false) {
    if (rowsFd != null) {
      fs.closeSync(rowsFd);
      rowsFd = null;
    }
    if (finalizeMeta && curTable && tableDir) {
      const meta = {
        name: curTable.name,
        pk: curTable.pk,
        mutable: !!curTable.mutable,
        order: curTable.order,
        archiveOnly: !!curTable.archiveOnly,
        skipMerge: !!curTable.skipMerge,
        skipColumns: curTable.skipColumns || [],
        columns: curTable.columns,
        column_types: curTable.column_types,
        ddl: curTable.ddl,
        row_count: tableRows,
        rows_file: `${curTable.name}.rows.jsonl`,
        format: 'jsonl-v1',
        rowPolicy: curTable.rowPolicy || null,
      };
      writeJson(path.join(tableDir, `${curTable.name}.json`), meta);
      try {
        fs.chmodSync(path.join(tableDir, `${curTable.name}.rows.jsonl`), 0o600);
      } catch {
        /* ignore */
      }
    }
    curTable = null;
    tableDir = null;
    tableRows = 0;
  }

  function handleLine(line) {
    if (!line.trim()) return;
    const rec = JSON.parse(line);
    switch (rec.type) {
      case 'begin':
        begin = rec;
        if (rec.tool !== 'canonical-state') throw new Error('stream tool mismatch');
        if (rec.tool_version !== TOOL_VERSION) {
          throw new Error(`stream tool_version ${rec.tool_version} != ${TOOL_VERSION}`);
        }
        break;
      case 'store': {
        closeTable(false);
        curStore = {
          path: rec.path,
          family: rec.family,
          schema: rec.schema,
          importable: rec.importable,
          blocker: rec.blocker,
          exported_at: rec.exported_at,
          ddl_by_table: rec.ddl_by_table || {},
          plugin_state_namespaces: rec.plugin_state_namespaces || null,
          id: Buffer.from(rec.path).toString('hex'),
          tables: [],
          archive_tables: [],
        };
        ensureDir(path.join(outDir, 'stores', curStore.id), 0o700);
        break;
      }
      case 'table': {
        closeTable(false);
        if (!curStore || curStore.path !== rec.path)
          throw new Error(`table without store ${rec.name}`);
        const sub = rec.archiveOnly ? 'archive' : 'tables';
        tableDir = path.join(outDir, 'stores', curStore.id, sub);
        ensureDir(tableDir, 0o700);
        rowsFd = fs.openSync(path.join(tableDir, `${rec.name}.rows.jsonl`), 'w', 0o600);
        tableRows = 0;
        curTable = rec;
        break;
      }
      case 'row': {
        if (!curTable || curTable.name !== rec.table || !curStore || curStore.path !== rec.path) {
          throw new Error(`row for unexpected table ${rec.table}`);
        }
        const encodedHash = payloadHash(rowPayload(rec.row, curTable.skipColumns || []));
        if (rec.hash !== encodedHash)
          throw new Error(`row hash mismatch ${rec.path}::${rec.table}`);
        if (pkKey(pkTuple(rec.row, curTable.pk)) !== pkKey(rec.pk)) {
          throw new Error(`row pk mismatch ${rec.path}::${rec.table}`);
        }
        if (curTable.rowPolicy === 'plugin_state' || curTable.name === 'plugin_state_entries') {
          const cls = classifyPluginStateRow(rec.row.plugin_id, rec.row.namespace);
          const want = curTable.archiveOnly ? 'archive' : 'canonical';
          if (cls.class !== want) {
            throw new Error(
              `receive-stream: plugin_state row class=${cls.class} into ${want} slice ${cls.plugin_id}/${cls.namespace}`,
            );
          }
        }
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        fs.writeSync(rowsFd, JSON.stringify({ pk: rec.pk, hash: rec.hash, row: rec.row }) + '\n');
        tableRows++;
        break;
      }
      case 'table_end': {
        if (!curTable || curTable.name !== rec.table)
          throw new Error(`table_end mismatch ${rec.table}`);
        if (tableRows !== rec.row_count) {
          throw new Error(
            `table_end count ${rec.row_count} != received ${tableRows} for ${rec.table}`,
          );
        }
        if (curTable.archiveOnly)
          curStore.archive_tables.push({ name: curTable.name, rows: tableRows });
        else {
          curStore.tables.push({
            name: curTable.name,
            rows: tableRows,
            mutable: !!curTable.mutable,
            has_ddl: !!curTable.ddl,
          });
        }
        closeTable(true);
        break;
      }
      case 'store_end': {
        closeTable(false);
        if (!curStore || curStore.path !== rec.path)
          throw new Error(`store_end mismatch ${rec.path}`);
        let logical_canonical = null;
        if (curStore.family === 'mempalace-chroma') {
          const tableMap = {};
          for (const t of curStore.tables) {
            tableMap[t.name] = loadTableFile(
              path.join(outDir, 'stores', curStore.id, 'tables', `${t.name}.json`),
            );
          }
          logical_canonical = computeChromaLogicalCanonical(tableMap);
        }
        writeJson(path.join(outDir, 'stores', curStore.id, 'meta.json'), {
          path: curStore.path,
          family: curStore.family,
          schema: curStore.schema,
          importable: curStore.importable,
          blocker: curStore.blocker,
          exported_at: curStore.exported_at,
          logical_canonical,
          plugin_state_namespaces: curStore.plugin_state_namespaces || null,
          ddl_by_table: curStore.ddl_by_table,
        });
        stores.push({
          id: curStore.id,
          path: curStore.path,
          family: curStore.family,
          schema_fingerprint: curStore.schema.fingerprint,
          schema_meta: curStore.schema.schema_meta,
          importable: curStore.importable,
          blocker: curStore.blocker,
          logical_canonical: logical_canonical
            ? {
                documents: logical_canonical.documents,
                canonical_hash: logical_canonical.canonical_hash,
              }
            : null,
          plugin_state_namespaces: curStore.plugin_state_namespaces || null,
          tables: curStore.tables,
          archive_tables: curStore.archive_tables,
        });
        curStore = null;
        break;
      }
      case 'file': {
        const rel = normalizeCanonicalFileRel(rec.path);
        const fileRoot = path.join(outDir, 'files');
        const dest = assertSafeRel(fileRoot, rel);
        ensureDir(path.dirname(dest), 0o700);
        const fileBuf = Buffer.from(rec.content_base64, 'base64');
        if (sha256(fileBuf) !== rec.sha256) throw new Error(`file hash mismatch ${rel}`);
        fs.writeFileSync(dest, fileBuf, { mode: 0o600 });
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        writeJson(dest + '.meta.json', { path: rel, bytes: rec.bytes, sha256: rec.sha256 });
        filesMeta.push({ path: rel, bytes: rec.bytes, sha256: rec.sha256 });
        break;
      }
      case 'end': {
        closeTable();
        if (stores.length !== rec.stores)
          throw new Error(`end stores ${rec.stores} != ${stores.length}`);
        if (filesMeta.length !== rec.files)
          throw new Error(`end files ${rec.files} != ${filesMeta.length}`);
        const rowSum = stores.reduce(
          (a, s) =>
            a +
            s.tables.reduce((b, t) => b + t.rows, 0) +
            s.archive_tables.reduce((b, t) => b + t.rows, 0),
          0,
        );
        if (rowSum !== rec.rows) throw new Error(`end rows ${rec.rows} != assembled ${rowSum}`);
        const manifest = {
          tool: 'canonical-state',
          tool_version: TOOL_VERSION,
          label: begin?.label || 'source',
          exported_at: begin?.exported_at || new Date().toISOString(),
          consistency: CONSISTENCY_WARNING,
          stores,
          files: filesMeta,
          chroma_import_blocker: FAMILIES.families['mempalace-chroma']?.blocker,
          rebuild_on_target: [
            'openclaw memory index --force --agent <id>  # memorySearch / sqlite-vec / FTS only',
            'session_transcript_active_events is archive-only derived projection (never merge/apply; preserve native Azure view)',
            'MemPalace Chroma documents: logical parity verify; apply blocked pending MemPalace/Chroma owning API',
          ],
          excluded: [
            'credentials/tokens/auth_profile_*/secret_store/device_*/delivery_queue',
            'cron_jobs/cron_run_receipts/worker_session_placements',
            'memory_index_* / embedding_cache / *_fts / *_vec / standing_intents',
            'session_pending_inputs (archived inert; never applied as executable)',
            'session_transcript_active_events (derived active projection; archive inert)',
            'raw live sqlite/WAL byte copies',
          ],
          received_via: 'receive-stream',
        };
        writeJson(path.join(outDir, 'manifest.json'), manifest);
        summary = summarizeManifest(manifest);
        break;
      }
      default:
        throw new Error(`unknown stream record type ${rec.type}`);
    }
  }

  let pending = '';
  const chunk = Buffer.alloc(1024 * 1024);
  const decoder = new StringDecoder('utf8');
  for (;;) {
    let n = 0;
    try {
      n = fs.readSync(inputFd, chunk, 0, chunk.length, null);
    } catch (e) {
      if (e && (e.code === 'EOF' || e.code === 'EAGAIN')) break;
      throw e;
    }
    if (n === 0) break;
    pending += decoder.write(chunk.subarray(0, n));
    let idx;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    while ((idx = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, idx);
      pending = pending.slice(idx + 1);
      handleLine(line);
    }
  }
  pending += decoder.end();
  if (pending.trim()) handleLine(pending);
  if (!summary) throw new Error('stream ended without end record');
  return summary;
}

function planHeaderBytes(plan, opsCountEstimate = 0) {
  // Size of a batch/plan shell without ops payloads (preserve arrays omitted).
  const shell = {
    tool: plan.tool,
    tool_version: plan.tool_version,
    mode: plan.mode,
    consistency: plan.consistency,
    planned_at: plan.planned_at,
    store_fingerprints: plan.store_fingerprints,
    resolution: plan.resolution,
    summary: plan.summary,
    conflicts: [],
    ops: new Array(opsCountEstimate).fill(null),
    preserve: [],
    preserve_summary: {
      count: plan.preserve_count ?? (plan.preserve || []).length,
      parent_plan_sha256: 'x'.repeat(64),
    },
    ok: true,
    split: { index: 0, parent_plan_sha256: 'x'.repeat(64) },
  };
  // null placeholders underestimate; caller adds exact per-op UTF-8 sizes.
  return Buffer.byteLength(JSON.stringify(shell, null, 2), 'utf8');
}

function savePlan(plan, outPath) {
  // Always write header + ops.jsonl for CLI plans (never one giant stringify of all ops).
  const abs = path.resolve(outPath);
  ensureDir(path.dirname(abs), 0o700);
  const dir = path.dirname(abs);
  const opsName = 'ops.jsonl';
  const opsAbs = path.join(dir, opsName);
  assertSafeRel(dir, opsName);
  const fd = fs.openSync(opsAbs, 'w', 0o600);
  let opsCount = 0;
  try {
    for (const op of plan.ops || []) {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      fs.writeSync(fd, JSON.stringify(op) + '\n');
      opsCount++;
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(opsAbs, 0o600);
  } catch {
    /* ignore */
  }
  const preserveCount = (plan.preserve || []).length;
  let preserveFile = null;
  if ((plan.preserve || []).length) {
    preserveFile = 'preserve.jsonl';
    const pfd = fs.openSync(path.join(dir, preserveFile), 'w', 0o600);
    try {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      for (const p of plan.preserve) fs.writeSync(pfd, JSON.stringify(p) + '\n');
    } finally {
      fs.closeSync(pfd);
    }
  }
  let skippedFile = null;
  const skippedCount = (plan.skipped || []).length;
  if (skippedCount) {
    skippedFile = 'skipped.jsonl';
    const sfd = fs.openSync(path.join(dir, skippedFile), 'w', 0o600);
    try {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      for (const row of plan.skipped) fs.writeSync(sfd, JSON.stringify(row) + '\n');
    } finally {
      fs.closeSync(sfd);
    }
  }
  let blockersFile = null;
  const blockersCount = (plan.dependency_blockers || []).length;
  if (blockersCount) {
    blockersFile = 'dependency_blockers.jsonl';
    const bfd = fs.openSync(path.join(dir, blockersFile), 'w', 0o600);
    try {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      for (const row of plan.dependency_blockers) fs.writeSync(bfd, JSON.stringify(row) + '\n');
    } finally {
      fs.closeSync(bfd);
    }
  }
  const header = {
    tool: plan.tool,
    tool_version: plan.tool_version,
    command: plan.command || null,
    mode: plan.mode,
    consistency: plan.consistency,
    planned_at: plan.planned_at,
    store_fingerprints: plan.store_fingerprints,
    resolution: plan.resolution,
    summary: plan.summary,
    conflicts: plan.conflicts || [],
    ok: plan.ok,
    format: 'plan-jsonl-v1',
    ops_file: opsName,
    ops_count: opsCount,
    preserve_count: preserveCount,
    preserve_file: preserveFile,
    skipped_count: skippedCount,
    skipped_file: skippedFile,
    dependency_blockers_count: blockersCount,
    dependency_blockers_file: blockersFile,
    note: plan.note || null,
    // legacy empty arrays so old readers don't crash on missing keys
    ops: [],
    preserve: [],
  };
  writeJson(abs, header);
  return { path: abs, ops_file: opsAbs, ops_count: opsCount, preserve_count: preserveCount };
}

function assertPlanOpsAllowlist(ops) {
  // Recompute allowlist from TABLE_SPECS — refuse forged archive-only / skipMerge ops on load.
  for (const op of ops || []) {
    if (!op || op.store === 'files') continue;
    if (op.cleanup_control_state) {
      if (!CONTROL_STATE_ARCHIVE_TABLES.includes(op.table)) {
        throw new Error(`plan load refuses cleanup_control_state for table ${op.table}`);
      }
      continue;
    }
    if (!op.family || !op.table) continue;
    const def = findSpec(op.family, op.table);
    if (!def || def.archiveOnly || def.skipMerge) {
      throw new Error(`plan load refuses archive-only/skipMerge table ${op.table}`);
    }
  }
}

function loadPlan(planPath, { loadOps = true, loadPreserve = false } = {}) {
  const abs = path.resolve(planPath);
  const plan = readJson(abs);
  if (plan.tool !== 'canonical-state' || plan.tool_version !== TOOL_VERSION) {
    throw new Error(`plan tool/version mismatch at ${planPath}`);
  }
  if (plan.ops_file || plan.format === 'plan-jsonl-v1') {
    const dir = path.dirname(abs);
    const rel = plan.ops_file || 'ops.jsonl';
    const opsAbs = assertSafeRel(dir, rel);
    if (fs.existsSync(opsAbs) && fs.lstatSync(opsAbs).isSymbolicLink()) {
      throw new Error(`symlink rejected ops_file: ${rel}`);
    }
    if (loadOps) {
      const ops = [];
      const n = iterateJsonlFile(opsAbs, (op) => ops.push(op));
      if (plan.ops_count != null && n !== plan.ops_count) {
        throw new Error(`ops_file count ${n} != ops_count ${plan.ops_count}`);
      }
      assertPlanOpsAllowlist(ops);
      plan.ops = ops;
    } else {
      plan.ops = plan.ops || [];
    }
    if (loadPreserve && plan.preserve_file) {
      const pAbs = assertSafeRel(dir, plan.preserve_file);
      const preserve = [];
      iterateJsonlFile(pAbs, (row) => preserve.push(row));
      plan.preserve = preserve;
    } else {
      plan.preserve = plan.preserve || [];
    }
    return plan;
  }
  // Legacy inline ops[] plan
  plan.ops = plan.ops || [];
  plan.preserve = plan.preserve || [];
  plan.preserve_count = plan.preserve_count ?? plan.preserve.length;
  assertPlanOpsAllowlist(plan.ops);
  return plan;
}

function splitPlan(planPath, outDir, maxBytes) {
  const plan = loadPlan(planPath, { loadOps: true, loadPreserve: false });
  if (plan.tool !== 'canonical-state' || plan.tool_version !== TOOL_VERSION) {
    throw new Error('split-plan: plan tool/version mismatch');
  }
  if (plan.ok !== true || !Array.isArray(plan.conflicts) || plan.conflicts.length) {
    throw new Error('split-plan: unresolved conflicts; refusing to create applicable batches');
  }
  maxBytes = Number(maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes < 1024)
    throw new Error('split-plan: --max-bytes too small');
  ensureDir(outDir, 0o700);

  const ops = [...(plan.ops || [])];
  ops.sort((a, b) => {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const sa = a.store === 'files' ? '\uffff' + (a.file?.path || a.pk?.[0] || '') : a.store;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const sb = b.store === 'files' ? '\uffff' + (b.file?.path || b.pk?.[0] || '') : b.store;
    if (sa !== sb) return sa < sb ? -1 : 1;
    const oa = findSpec(a.family, a.table)?.order ?? (a.store === 'files' ? 9000 : 500);
    const ob = findSpec(b.family, b.table)?.order ?? (b.store === 'files' ? 9000 : 500);
    if (oa !== ob) return oa - ob;
    return pkKey(a.pk) < pkKey(b.pk) ? -1 : pkKey(a.pk) > pkKey(b.pk) ? 1 : 0;
  });

  // Digest parent without re-stringifying giant inline ops when plan is JSONL-header-only
  let parentSha;
  if (plan.ops_file || plan.format === 'plan-jsonl-v1') {
    const headerBuf = fs.readFileSync(path.resolve(planPath));
    const opsAbs = assertSafeRel(
      path.dirname(path.resolve(planPath)),
      plan.ops_file || 'ops.jsonl',
    );
    parentSha = sha256(Buffer.concat([headerBuf, fs.readFileSync(opsAbs)]));
  } else {
    parentSha = sha256(fs.readFileSync(planPath));
  }

  const preserveCount = plan.preserve_count ?? (plan.preserve || []).length;
  const shellBytes = planHeaderBytes({ ...plan, preserve_count: preserveCount }, 0);
  // Pretty-print adds commas/newlines between ops; budget ~opBytes + 4 per op is safe upper bound vs compact,
  // and we verify final rendered size after flush.
  const batches = [];
  let cur = [];
  let curOpBytes = 0;

  function renderBatch(opsSlice, idx) {
    const batchPlan = {
      tool: plan.tool,
      tool_version: plan.tool_version,
      mode: plan.mode,
      consistency: plan.consistency,
      planned_at: plan.planned_at,
      store_fingerprints: plan.store_fingerprints,
      resolution: plan.resolution,
      summary: {
        ...plan.summary,
        split_batch: idx,
        split_ops: opsSlice.length,
      },
      conflicts: [],
      ops: opsSlice,
      preserve: [],
      preserve_summary: { count: preserveCount, parent_plan_sha256: parentSha },
      ok: true,
      split: { index: idx, parent_plan_sha256: parentSha },
    };
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const body = JSON.stringify(batchPlan, null, 2) + '\n';
    return { body, bytes: Buffer.byteLength(body, 'utf8') };
  }

  function opByteLen(op) {
    return Buffer.byteLength(JSON.stringify(op), 'utf8');
  }

  function flush() {
    if (!cur.length) return;
    // Peel trailing ops if pretty-printed batch exceeds limit (estimate may undershoot).
    const overflow = [];
    for (;;) {
      const idx = batches.length;
      const { body, bytes } = renderBatch(cur, idx);
      if (bytes <= maxBytes) {
        const name = `batch-${String(idx).padStart(4, '0')}.json`;
        fs.writeFileSync(path.join(outDir, name), body, { mode: 0o600 });
        batches.push({
          file: name,
          index: idx,
          bytes,
          sha256: sha256(Buffer.from(body)),
          ops: cur.length,
          inserts: cur.filter((o) => o.action === 'insert').length,
          updates: cur.filter((o) => o.action === 'update').length,
          stores: [...new Set(cur.map((o) => o.store))],
        });
        // Detach the remainder before clearing overflow; aliasing these arrays
        // silently dropped peeled operations when pretty output exceeded budget.
        cur = overflow.splice(0);
        curOpBytes = cur.reduce((a, o) => a + opByteLen(o), 0);
        if (cur.length) {
          // continue loop to flush remainder that was peeled
          continue;
        }
        return;
      }
      if (cur.length === 1) {
        const op = cur[0];
        throw new Error(
          `oversized single op exceeds --max-bytes=${maxBytes}: store=${op.store} table=${op.table} pk=${JSON.stringify(op.pk)} bytes=${bytes} (never drop)`,
        );
      }
      overflow.unshift(cur.pop());
    }
  }

  for (const op of ops) {
    const opBytes = opByteLen(op);
    // One-time size per op (O(n)); conservative estimate then verify on flush
    const alone = renderBatch([op], batches.length);
    if (alone.bytes > maxBytes) {
      throw new Error(
        `oversized single op exceeds --max-bytes=${maxBytes}: store=${op.store} table=${op.table} pk=${JSON.stringify(op.pk)} bytes=${alone.bytes} (never drop)`,
      );
    }
    const nextEst =
      shellBytes + Math.ceil((curOpBytes + opBytes) * 1.25) + (cur.length + 1) * 24 + 4096;
    if (cur.length && nextEst > maxBytes) flush();
    cur.push(op);
    curOpBytes += opBytes;
  }
  flush();

  if (batches.reduce((a, b) => a + b.ops, 0) !== ops.length) {
    throw new Error('split-plan lost ops');
  }
  const manifest = {
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    kind: 'split-plan-manifest',
    max_bytes: maxBytes,
    parent_plan: path.basename(planPath),
    parent_plan_sha256: parentSha,
    mode: plan.mode,
    store_fingerprints: plan.store_fingerprints,
    resolution: plan.resolution,
    total_ops: ops.length,
    preserve_count: preserveCount,
    batches,
    recovery:
      'Apply batches in index order with bounded NODE_OPTIONS heap; journal each batch. On failure, CAS-rollback completed batches in reverse index order using each batch journal.',
  };
  writeJson(path.join(outDir, 'manifest.json'), manifest);
  return {
    ok: true,
    out: outDir,
    batches: batches.length,
    total_ops: ops.length,
    max_bytes: maxBytes,
  };
}

/**
 * Layout/preflight: classify every known SQLite path, table/column shape, and
 * plugin_state namespaces BEFORE streaming large row payloads. Does not SELECT *
 * or read value_json — only metadata + DISTINCT (plugin_id, namespace).
 */
function preflightLayout(root) {
  root = normalizeRoot(root);
  const coordination_excluded = [];
  const stores = [];
  const unknown_paths = [];
  const errors = [];

  for (const f of walkFiles(root)) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    if (!/\.(sqlite3?|db)$/i.test(rel)) continue;
    if (/-wal$|-shm$|-journal$/i.test(rel)) continue;
    if (GENERATION_COORDINATION_RE.test(rel)) {
      const lockDb = openReadTx(f);
      try {
        const n = tableNames(lockDb).length;
        if (n) {
          errors.push(`generation coordination DB has tables; review required: ${rel}`);
        } else {
          coordination_excluded.push(rel);
        }
      } finally {
        closeReadTx(lockDb);
      }
      continue;
    }
    if (
      !(
        rel.startsWith('runtime/agents/') ||
        rel.startsWith('runtime/state/') ||
        rel.startsWith('mempalace/')
      )
    ) {
      continue;
    }
    try {
      assertSafeRel(root, rel);
      const db = openReadTx(f);
      try {
        const names = tableNames(db);
        const family = detectFamily(rel, db);
        if (family === 'unknown') {
          errors.push(`unknown schema family for ${rel}`);
          unknown_paths.push(rel);
          continue;
        }
        const classified = classifyTables(family, names);
        const specs = tableSpecs(family).filter(
          (t) => names.includes(t.name) && classified.canonical.has(t.name),
        );
        const table_checks = [];
        for (const def of specs) {
          const cols = pragmaColumns(db, def.name).map((c) => c.name);
          const missingPk = def.pk.filter((c) => !cols.includes(c));
          if (missingPk.length) {
            errors.push(`${rel}::${def.name} missing pk columns: ${missingPk.join(',')}`);
          }
          table_checks.push({
            name: def.name,
            pk: def.pk,
            columns: cols,
            rowPolicy: def.rowPolicy || null,
            archiveOnly: !!def.archiveOnly,
          });
        }
        let plugin_state_namespaces = null;
        if (names.includes('plugin_state_entries') && family === 'openclaw-state') {
          plugin_state_namespaces = [];
          const distinct = db
            .prepare(
              'SELECT plugin_id, namespace, COUNT(*) AS rows FROM plugin_state_entries GROUP BY plugin_id, namespace ORDER BY plugin_id, namespace',
            )
            .all();
          for (const d of distinct) {
            try {
              const cls = classifyPluginStateRow(d.plugin_id, d.namespace);
              plugin_state_namespaces.push({
                plugin_id: cls.plugin_id,
                namespace: cls.namespace,
                class: cls.class,
                rows: d.rows,
              });
            } catch (e) {
              errors.push(String(e.message || e));
            }
          }
        }
        stores.push({
          path: rel,
          family,
          importable: classified.importable,
          tables: table_checks,
          plugin_state_namespaces,
        });
      } finally {
        closeReadTx(db);
      }
    } catch (e) {
      errors.push(`${rel}: ${e.message || e}`);
    }
  }

  return {
    ok: errors.length === 0,
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    command: 'preflight',
    root,
    stores,
    coordination_excluded,
    unknown_paths,
    errors,
    note: 'Metadata-only preflight; revalidate during each live data snapshot. Does not stream row payloads.',
  };
}

/** Stream-copy a file in bounded chunks (no full buffer). */
function streamCopyFile(src, dest, mode = 0o600) {
  ensureDir(path.dirname(dest), 0o700);
  const rfd = fs.openSync(src, 'r');
  const wfd = fs.openSync(dest, 'w', mode);
  const chunk = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(rfd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      fs.writeSync(wfd, chunk, 0, n);
    }
  } finally {
    fs.closeSync(rfd);
    fs.closeSync(wfd);
  }
  try {
    fs.chmodSync(dest, mode);
  } catch {
    /* ignore */
  }
}

function indexBundleTableRows(tableObj) {
  const map = new Map();
  for (const r of tableObj.rows || []) {
    map.set(pkKey(r.pk), r);
  }
  return map;
}

/**
 * Upgrade an immutable legacy bundle (v4 or v5) into the current TOOL_VERSION archive policy.
 * Verifies original row hashes; reclassifies archiveOnly tables (control-plane + active projection)
 * into archive/; strips session_nodes.entry_valid. Bounded stream copy; never copies a live DB.
 * Aliases: upgrade-legacy-v4 / upgrade-legacy-v5 / upgrade-legacy --from N
 */
function upgradeLegacyBundle(
  bundleDir,
  outDir,
  { fromVersion = null, command = 'upgrade-legacy' } = {},
) {
  bundleDir = path.resolve(bundleDir);
  outDir = path.resolve(outDir);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length) {
    throw new Error(`${command} requires empty --out; refusing existing data`);
  }
  const manifest = readJson(path.join(bundleDir, 'manifest.json'));
  if (manifest.tool !== 'canonical-state') throw new Error('upgrade: not a canonical-state bundle');
  const srcVersion = Number(manifest.tool_version);
  const expectedFrom = fromVersion != null ? Number(fromVersion) : srcVersion;
  if (![4, 5].includes(expectedFrom)) {
    throw new Error(
      `${command} accepts source tool_version 4 or 5, got expectedFrom=${expectedFrom}`,
    );
  }
  if (srcVersion !== expectedFrom) {
    throw new Error(`${command} expects tool_version ${expectedFrom}, got ${srcVersion}`);
  }
  if (srcVersion >= TOOL_VERSION) {
    throw new Error(
      `${command} refuses upgrade from ${srcVersion} to ${TOOL_VERSION} (already current or newer)`,
    );
  }
  ensureDir(outDir, 0o700);
  const upgradedStores = [];
  let verifiedRows = 0;
  let archiveMoved = 0;
  let entryValidStripped = 0;

  for (const s of manifest.stores || []) {
    const srcStore = path.join(bundleDir, 'stores', s.id);
    const dstStore = path.join(outDir, 'stores', s.id);
    ensureDir(dstStore, 0o700);
    const meta = readJson(path.join(srcStore, 'meta.json'));
    const family = s.family || meta.family;
    const tablesOut = [];
    const archiveOut = [];

    const processTableMeta = (tableMeta, fromArchive) => {
      const name = tableMeta.name;
      const def = findSpec(family, name);
      // Current policy: any TABLE_SPECS.archiveOnly (control-plane + active projection + pending inputs).
      const wantArchive =
        fromArchive || !!def?.archiveOnly || CONTROL_STATE_ARCHIVE_TABLES.includes(name);
      const srcSub = fromArchive ? 'archive' : 'tables';
      const dstSub = wantArchive ? 'archive' : 'tables';
      const srcMetaPath = path.join(srcStore, srcSub, `${name}.json`);
      const srcDir = path.join(srcStore, srcSub);
      const dstDir = path.join(dstStore, dstSub);
      ensureDir(dstDir, 0o700);

      // Only rewrite payloads when normalizing entry_valid; control reclassify is a stream-copy + meta move.
      const needsRewrite = name === 'session_nodes' && !fromArchive;

      const outMeta = {
        ...tableMeta,
        archiveOnly: wantArchive || !!tableMeta.archiveOnly,
        // Preserve original archive identity metadata on stream-copy (portable or physical).
        skipColumns: Array.isArray(tableMeta.skipColumns)
          ? tableMeta.skipColumns
          : def?.skipColumns || [],
        pk: tableMeta.pk || def?.pk || [],
        format: 'jsonl-v1',
        rows_file: `${name}.rows.jsonl`,
      };
      delete outMeta.rows;

      const verifyOriginalHash = (rec) => {
        if (!rec.hash) return;
        const candidates = [
          payloadHash(rowPayload(rec.row, [])),
          payloadHash(rowPayload(rec.row, def?.skipColumns || [])),
          payloadHash(rowPayload(rec.row, ['entry_valid'])),
        ];
        // Narrow: only session_state_events may need the source bundle's recorded skipColumns.
        if (name === 'session_state_events' && Array.isArray(tableMeta.skipColumns)) {
          candidates.push(payloadHash(rowPayload(rec.row, tableMeta.skipColumns)));
        }
        if (!candidates.includes(rec.hash)) {
          throw new Error(
            `upgrade original hash mismatch ${s.path}::${name} pk=${JSON.stringify(rec.pk)}`,
          );
        }
      };

      if (!needsRewrite && tableMeta.rows_file) {
        // Fast path: verify hashes while streaming, then stream-copy bytes (Unicode/blobs preserved).
        const srcRows = assertSafeRel(srcDir, tableMeta.rows_file);
        let n = 0;
        iterateJsonlFile(srcRows, (rec) => {
          verifyOriginalHash(rec);
          n++;
        });
        if (tableMeta.row_count != null && n !== tableMeta.row_count) {
          throw new Error(`upgrade row_count mismatch ${name}: ${n} != ${tableMeta.row_count}`);
        }
        streamCopyFile(srcRows, path.join(dstDir, `${name}.rows.jsonl`));
        outMeta.row_count = n;
        writeJson(path.join(dstDir, `${name}.json`), outMeta);
        verifiedRows += n;
        if (!fromArchive && wantArchive) archiveMoved++;
      } else {
        // Rewrite path: stream row-by-row (bounded); normalize entry_valid / move archive-only → archive/.
        const srcRows = tableMeta.rows_file ? assertSafeRel(srcDir, tableMeta.rows_file) : null;
        const wfd = fs.openSync(path.join(dstDir, `${name}.rows.jsonl`), 'w', 0o600);
        let n = 0;
        const writeRec = (rec) => {
          verifyOriginalHash(rec);
          const row = { ...rec.row };
          if (name === 'session_nodes' && 'entry_valid' in row) {
            delete row.entry_valid;
            entryValidStripped++;
          }
          const skip = def?.skipColumns || [];
          const payload = rowPayload(row, skip);
          const hash = payloadHash(payload);
          const pk = pkTuple(payload, def?.pk || tableMeta.pk || []);
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          fs.writeSync(wfd, JSON.stringify({ pk, hash, row: payload }) + '\n');
          n++;
        };
        try {
          if (srcRows && fs.existsSync(srcRows)) {
            iterateJsonlFile(srcRows, writeRec);
          } else {
            // Legacy inline rows[] in meta (small fixtures only).
            const loaded = loadTableFile(srcMetaPath);
            for (const rec of loaded.rows || []) writeRec(rec);
          }
        } finally {
          fs.closeSync(wfd);
        }
        if (tableMeta.row_count != null && n !== tableMeta.row_count) {
          throw new Error(`upgrade row_count mismatch ${name}: ${n} != ${tableMeta.row_count}`);
        }
        outMeta.row_count = n;
        writeJson(path.join(dstDir, `${name}.json`), outMeta);
        verifiedRows += n;
        if (!fromArchive && wantArchive) archiveMoved++;
      }

      if (wantArchive) archiveOut.push({ name, rows: outMeta.row_count });
      else
        tablesOut.push({
          name,
          rows: outMeta.row_count,
          mutable: !!tableMeta.mutable,
          has_ddl: !!tableMeta.ddl,
        });
    };

    for (const t of s.tables || []) {
      const tableMeta = readJson(path.join(srcStore, 'tables', `${t.name}.json`));
      processTableMeta(tableMeta, false);
    }
    for (const t of s.archive_tables || []) {
      const tableMeta = readJson(path.join(srcStore, 'archive', `${t.name}.json`));
      processTableMeta(tableMeta, true);
    }

    // Copy ddl/meta; keep original source values in meta provenance.
    writeJson(path.join(dstStore, 'meta.json'), {
      ...meta,
      upgraded_from_tool_version: srcVersion,
      upgrade_provenance: {
        source_bundle_label: manifest.label || null,
        source_tool_version: srcVersion,
        source_store_id: s.id,
        source_schema_fingerprint: s.schema_fingerprint || meta.schema?.fingerprint || null,
      },
    });
    upgradedStores.push({
      id: s.id,
      path: s.path,
      family,
      schema_fingerprint: s.schema_fingerprint,
      schema_meta: s.schema_meta,
      importable: s.importable,
      blocker: s.blocker,
      logical_canonical: s.logical_canonical || null,
      plugin_state_namespaces: s.plugin_state_namespaces || null,
      tables: tablesOut,
      archive_tables: archiveOut,
    });
  }

  // Stream-copy files/ with meta (bounded).
  const filesMeta = [];
  for (const f of manifest.files || []) {
    const rel = normalizeCanonicalFileRel(f.path);
    const srcAbs = assertSafeRel(path.join(bundleDir, 'files'), rel);
    const dstAbs = assertSafeRel(path.join(outDir, 'files'), rel);
    streamCopyFile(srcAbs, dstAbs);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const metaSrc = srcAbs + '.meta.json';
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    if (fs.existsSync(metaSrc)) streamCopyFile(metaSrc, dstAbs + '.meta.json');
    filesMeta.push({ path: rel, bytes: f.bytes, sha256: f.sha256 });
  }

  const outManifest = {
    ...manifest,
    tool_version: TOOL_VERSION,
    upgraded_from_tool_version: srcVersion,
    upgraded_at: new Date().toISOString(),
    stores: upgradedStores,
    files: filesMeta,
    excluded: [
      ...(manifest.excluded || []),
      'session_state_events/heads/upstream_links archive-only (inert control-plane)',
      'session_transcript_active_events archive-only (derived projection; never merge/apply)',
      'session_nodes.entry_valid stripped from canonical payload/hash (derived skip)',
    ],
  };
  writeJson(path.join(outDir, 'manifest.json'), outManifest);
  return {
    ok: true,
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    command,
    upgraded_from_tool_version: srcVersion,
    out: outDir,
    verified_rows: verifiedRows,
    archive_tables_reclassified: archiveMoved,
    entry_valid_stripped: entryValidStripped,
    stores: upgradedStores.length,
    files: filesMeta.length,
    note: `Original v${srcVersion} bundle left immutable; v${TOOL_VERSION} reclassifies archive-only tables (controls + active projection) as inert archive.`,
  };
}

function upgradeLegacyV4Bundle(bundleDir, outDir) {
  return upgradeLegacyBundle(bundleDir, outDir, { fromVersion: 4, command: 'upgrade-legacy-v4' });
}

function upgradeLegacyV5Bundle(bundleDir, outDir) {
  return upgradeLegacyBundle(bundleDir, outDir, { fromVersion: 5, command: 'upgrade-legacy-v5' });
}

/**
 * Dependency fail-closed for control-state cleanup.
 * Blockers:
 * - deleting events: preserved heads / watch_cursors referencing that sequence
 * - deleting heads: any native session_watch_cursors whose target_session_key OR
 *   watcher_session_key equals head.session_key (source watchers were never imported;
 *   any cursor is destination-native work — fail closed regardless of sequence;
 *   do not delete/update cursors or invent watermarks)
 * - FK children of deleting rows
 * Same session_key with multiple agent_ids is conservative: any cursor on that
 * session_key blocks every head cleanup for that session_key.
 */
function assertCleanupRowDependenciesClear(
  db,
  tableName,
  physicalRow,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  { deletingPks = new Set(), deletingEventSeqBySession = null } = {},
) {
  const blockers = [];
  const names = tableNames(db);

  if (tableName === 'session_state_heads' && physicalRow?.session_key != null) {
    const sessionKey = physicalRow.session_key;
    if (names.includes('session_watch_cursors')) {
      const cols = pragmaColumns(db, 'session_watch_cursors').map((c) => c.name);
      if (cols.includes('target_session_key') && cols.includes('watcher_session_key')) {
        const cursors = db
          .prepare(
            `SELECT watcher_session_key, target_session_key FROM session_watch_cursors
             WHERE target_session_key = ? OR watcher_session_key = ?`,
          )
          .all(sessionKey, sessionKey);
        for (const c of cursors) {
          blockers.push(
            `native watch_cursor ${c.watcher_session_key}->${c.target_session_key} references cleanup head session_key=${sessionKey}`,
          );
        }
      }
    }
  }

  if (tableName === 'session_state_events' && physicalRow?.sequence != null) {
    const seq = Number(physicalRow.sequence);
    const sessionKey = physicalRow.session_key;
    if (names.includes('session_state_heads')) {
      const heads = db
        .prepare(
          `SELECT session_key, agent_id, last_sequence, pruned_max_sequence FROM session_state_heads WHERE session_key = ?`,
        )
        .all(sessionKey);
      for (const h of heads) {
        const hKey = pkKey([h.session_key, h.agent_id]);
        if (deletingPks.has(hKey)) continue; // head itself is being cleaned up
        if (Number(h.last_sequence) === seq) {
          blockers.push(
            `preserved head ${h.session_key}/${h.agent_id} last_sequence=${h.last_sequence} references deleting event sequence=${seq}`,
          );
        }
      }
    }
    if (names.includes('session_watch_cursors')) {
      const cols = pragmaColumns(db, 'session_watch_cursors').map((c) => c.name);
      if (cols.includes('last_seen_sequence') && cols.includes('target_session_key')) {
        const cursors = db
          .prepare(
            `SELECT watcher_session_key, target_session_key, last_seen_sequence, notified_sequence, material_sequence
             FROM session_watch_cursors WHERE target_session_key = ?`,
          )
          .all(sessionKey);
        for (const c of cursors) {
          const hits = [c.last_seen_sequence, c.notified_sequence, c.material_sequence]
            .map(Number)
            .filter((n) => n === seq);
          if (hits.length) {
            blockers.push(
              `watch_cursor ${c.watcher_session_key}->${c.target_session_key} references deleting event sequence=${seq}`,
            );
          }
        }
      }
    }
  }

  // Generic FK children of this row (if any declared).
  const def = findSpec('openclaw-state', tableName);
  if (def) {
    const pkVals = def.pk.map((c) => physicalRow[c]);
    const kids = listFkChildren(db, tableName, def.pk, pkVals);
    for (const kid of kids) {
      blockers.push(`FK child ${kid.table} references ${tableName} pk=${JSON.stringify(pkVals)}`);
    }
  }

  return { ok: blockers.length === 0, blockers };
}

function loadControlSliceFromBundle(bundle, storePath, tableName) {
  const store = (bundle.stores || []).find((s) => s.path === storePath);
  if (!store) return new Map();
  // v4: under tables; v5: under archive. Prefer archive then tables.
  const table = store.archive?.[tableName] || store.tables?.[tableName];
  if (!table) return new Map();
  return indexBundleTableRows(table);
}

function controlEventTableFromBundle(bundle, storePath) {
  const store = (bundle.stores || []).find((s) => s.path === storePath);
  if (!store) return null;
  return store.archive?.session_state_events || store.tables?.session_state_events || null;
}

/**
 * plan-control-cleanup only undoes the old v4 portable import. Physical-sequence
 * archives were never v4-imported — refuse rather than guess mixed A1/B0 indexes.
 */
function assertPortableControlEventCleanupInputs(b0, a1, storeRel) {
  for (const [label, bundle] of [
    ['b0', b0],
    ['a1', a1],
  ]) {
    const table = controlEventTableFromBundle(bundle, storeRel);
    if (!table) continue;
    const pk = table.pk || [];
    const skip = table.skipColumns || [];
    const portablePk =
      pk.length === CONTROL_EVENT_CLEANUP_PK.length &&
      pk.every((c, i) => c === CONTROL_EVENT_CLEANUP_PK[i]);
    const portableSkip =
      skip.length === CONTROL_EVENT_CLEANUP_SKIP.length &&
      skip.every((c, i) => c === CONTROL_EVENT_CLEANUP_SKIP[i]);
    if (!portablePk || !portableSkip) {
      throw new Error(
        `plan-control-cleanup refuses ${label} session_state_events archive identity ` +
          `(pk=${JSON.stringify(pk)}, skipColumns=${JSON.stringify(skip)}); ` +
          `only legacy portable pk=[dedupe_key] skipColumns=[sequence] is supported ` +
          `(physical-sequence archives were never v4-imported)`,
      );
    }
  }
}

/** Allowed head columns that may drift solely from native retention pruning. */
const HEAD_PRUNE_DRIFT_FIELDS = Object.freeze(['pruned_max_sequence', 'updated_at']);

/**
 * True when current head equals B0 on identity/watermark fields, with only monotonic
 * pruned_max_sequence / updated_at increases (native pruner stamp).
 */
function classifyNativePruneOnlyHeadDrift(b0RowObj, physical) {
  const b0 = b0RowObj?.row || b0RowObj;
  if (!b0 || !physical) return { ok: false, reason: 'missing_row' };
  const b0Keys = new Set(Object.keys(b0));
  const curKeys = new Set(Object.keys(physical).filter((k) => physical[k] !== undefined));
  // Unknown / unexpected columns on either side → refuse.
  for (const k of curKeys) {
    if (!b0Keys.has(k)) return { ok: false, reason: 'unknown_field_changed', field: k };
  }
  for (const k of b0Keys) {
    if (!curKeys.has(k) && b0[k] !== null && b0[k] !== undefined) {
      return { ok: false, reason: 'unknown_field_changed', field: k };
    }
  }
  const changed = [];
  for (const k of b0Keys) {
    const bv = b0[k];
    const cv = physical[k];
    // Bundle values may be encoded; compare via JSON-stable encodeValue.
    const bEnc = encodeValue(bv);
    const cEnc = encodeValue(cv);
    if (JSON.stringify(bEnc) !== JSON.stringify(cEnc)) changed.push(k);
  }
  if (!changed.length) return { ok: true, exact: true, audit_reason: null };
  for (const k of changed) {
    if (!HEAD_PRUNE_DRIFT_FIELDS.includes(k)) {
      if (k === 'last_sequence') return { ok: false, reason: 'last_sequence_changed' };
      return { ok: false, reason: 'unknown_field_changed', field: k };
    }
  }
  const bPruned = Number(b0.pruned_max_sequence ?? 0);
  const cPruned = Number(physical.pruned_max_sequence ?? 0);
  const bUpdated = Number(b0.updated_at ?? 0);
  const cUpdated = Number(physical.updated_at ?? 0);
  if (cPruned < bPruned) return { ok: false, reason: 'pruned_max_sequence_not_monotonic' };
  if (cUpdated < bUpdated) return { ok: false, reason: 'updated_at_not_monotonic' };
  // last_sequence / session_key / agent_id must be unchanged (already enforced by changed set).
  return { ok: true, exact: false, audit_reason: 'native_prune_only_drift' };
}

/**
 * Refuse cleanup only when head.last_sequence addresses a SAME (session_key, agent_id)
 * live event that is not the frozen B0 public payload (later native work on THIS head).
 * Foreign-session events at the imported watermark coordinate are broken import overlap —
 * keep that foreign event, allow cleanup of our unchanged/prune-only imported head.
 * Missing event at that sequence (pruned gap) is allowed.
 */
function headLastSequencePointsToNonB0Event(db, head, b0EventsByDedupe, eventDef) {
  if (!namesInclude(db, 'session_state_events')) return null;
  const seq = Number(head.last_sequence);
  if (!Number.isFinite(seq)) {
    return { reason: 'head_last_sequence_points_to_non_b0_event', detail: 'invalid last_sequence' };
  }
  const ev = db.prepare(`SELECT * FROM session_state_events WHERE sequence = ?`).get(seq);
  if (!ev) return null;
  // Foreign coordinate: other head owns this sequence — not later-native work on this head.
  if (ev.session_key !== head.session_key || ev.agent_id !== head.agent_id) return null;
  const b0Ev = b0EventsByDedupe.get(pkKey([ev.dedupe_key]));
  if (!b0Ev) {
    return {
      reason: 'head_last_sequence_points_to_non_b0_event',
      detail: `same-pair live event dedupe_key not in B0 at sequence ${seq}`,
      event_dedupe_key: ev.dedupe_key ?? null,
    };
  }
  const liveHash = payloadHash(rowPayload(ev, eventDef.skipColumns || []));
  if (liveHash !== b0Ev.hash) {
    return {
      reason: 'head_last_sequence_points_to_non_b0_event',
      detail: `same-pair live event payload != B0 at sequence ${seq}`,
      event_dedupe_key: ev.dedupe_key ?? null,
    };
  }
  return null;
}

/** Snapshot event occupying head.last_sequence for TOCTOU CAS (null absence allowed). */
function snapshotLastSequenceEvent(db, head) {
  const seq = Number(head.last_sequence);
  if (!Number.isFinite(seq)) {
    return { sequence: null, dedupe_key: null, physical_hash: null };
  }
  if (!namesInclude(db, 'session_state_events')) {
    return { sequence: seq, dedupe_key: null, physical_hash: null };
  }
  const ev = db.prepare(`SELECT * FROM session_state_events WHERE sequence = ?`).get(seq);
  if (!ev) return { sequence: seq, dedupe_key: null, physical_hash: null };
  return {
    sequence: seq,
    dedupe_key: ev.dedupe_key ?? null,
    physical_hash: payloadHash(rowPayload(ev, [])),
  };
}

/**
 * Under BEGIN IMMEDIATE: current event at head.last_sequence must match plan snapshot.
 * Protects new native events arriving (or planned references disappearing) between plan/apply.
 */
function assertCleanupHeadReferenceCas(db, head, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new Error('cleanup head missing expected_last_sequence_event under apply');
  }
  const seq = Number(head.last_sequence);
  if (expected.sequence !== seq) {
    throw new Error(
      `cleanup head reference sequence mismatch: expected ${expected.sequence} head.last_sequence=${seq}`,
    );
  }
  const live = snapshotLastSequenceEvent(db, head);
  const expAbsent = expected.physical_hash == null && expected.dedupe_key == null;
  const liveAbsent = live.physical_hash == null && live.dedupe_key == null;
  if (expAbsent && liveAbsent) return;
  if (expAbsent && !liveAbsent) {
    throw new Error(
      `cleanup head reference CAS failed: new event arrived at last_sequence=${seq} dedupe_key=${live.dedupe_key}`,
    );
  }
  if (!expAbsent && liveAbsent) {
    throw new Error(
      `cleanup head reference CAS failed: referenced event disappeared at last_sequence=${seq}`,
    );
  }
  if (live.dedupe_key !== expected.dedupe_key || live.physical_hash !== expected.physical_hash) {
    throw new Error(
      `cleanup head reference CAS failed at last_sequence=${seq}: expected dedupe=${expected.dedupe_key} hash=${expected.physical_hash} got dedupe=${live.dedupe_key} hash=${live.physical_hash}`,
    );
  }
}

function namesInclude(db, table) {
  return tableNames(db).includes(table);
}

/**
 * Narrow corrective cleanup plan: delete only previously v4-imported control-state
 * rows that are present in frozen B0, absent from A1 pre-import baseline, and whose
 * current target afterimage still matches the imported source payload (or heads with
 * native_prune_only_drift). Never deletes A1 keys or later native edits.
 */
function planControlCleanup({ b0Bundle, a1Bundle, targetRoot }) {
  targetRoot = normalizeRoot(targetRoot);
  const storeRel = 'runtime/state/openclaw.sqlite';
  const abs = path.join(targetRoot, storeRel);
  if (!fs.existsSync(abs)) throw new Error(`target missing ${storeRel}`);

  // Read-only accept of frozen B0/A1 provenance (v4 tables or v5+/current archive). No cleanup scope change.
  const b0 =
    typeof b0Bundle === 'string'
      ? loadBundle(b0Bundle, { acceptVersions: [4, 5, TOOL_VERSION] })
      : b0Bundle;
  const a1 =
    typeof a1Bundle === 'string'
      ? loadBundle(a1Bundle, { acceptVersions: [4, 5, TOOL_VERSION] })
      : a1Bundle;
  // Physical-sequence event archives are export-only provenance — never cleanup repair inputs.
  assertPortableControlEventCleanupInputs(b0, a1, storeRel);

  const db = openReadTx(abs);
  const ops = [];
  const skipped = [];
  const dependency_blockers = [];
  let fingerprint = null;
  let nativePruneOnly = 0;
  try {
    const family = detectFamily(storeRel, db);
    if (family !== 'openclaw-state')
      throw new Error(`expected openclaw-state at ${storeRel}, got ${family}`);
    const names = tableNames(db);
    const classified = classifyTables(family, names);
    const specs = tableSpecs(family).filter(
      (t) => names.includes(t.name) && classified.canonical.has(t.name),
    );
    const fpTables = specs.map((t) => t.name);
    if (names.includes('schema_meta') && !fpTables.includes('schema_meta'))
      fpTables.push('schema_meta');
    fingerprint = schemaFingerprint(db, fpTables).fingerprint;

    const b0EventsByDedupe = loadControlSliceFromBundle(b0, storeRel, 'session_state_events');
    const eventDef = findSpec(family, 'session_state_events');
    const deleteHeadKeys = new Set();
    const pending = [];

    for (const tableName of CONTROL_STATE_ARCHIVE_TABLES) {
      if (!names.includes(tableName)) continue;
      const def = findSpec(family, tableName);
      const b0Map = loadControlSliceFromBundle(b0, storeRel, tableName);
      const a1Map = loadControlSliceFromBundle(a1, storeRel, tableName);

      for (const [key, b0Row] of b0Map) {
        if (a1Map.has(key)) {
          skipped.push({
            table: tableName,
            pk: b0Row.pk,
            reason: 'present_in_a1_baseline',
          });
          continue;
        }
        const physical = readPhysicalRow(db, def, b0Row.pk);
        if (!physical) {
          // Source events removed by native pruner: already clean — never recreate.
          skipped.push({
            table: tableName,
            pk: b0Row.pk,
            reason: tableName === 'session_state_events' ? 'already_clean' : 'absent_from_target',
          });
          continue;
        }
        const physicalHash = payloadHash(rowPayload(physical, []));
        const canonicalHash = payloadHash(rowPayload(physical, def.skipColumns || []));
        const sourceHash = b0Row.hash;
        let audit_reason = null;

        if (tableName === 'session_state_events') {
          if (canonicalHash !== sourceHash) {
            skipped.push({
              table: tableName,
              pk: b0Row.pk,
              reason: 'target_diverged_from_imported_source',
              source_hash: sourceHash,
              target_canonical_hash: canonicalHash,
              target_physical_hash: physicalHash,
            });
            continue;
          }
        } else if (tableName === 'session_state_heads') {
          const exact = physicalHash === sourceHash || canonicalHash === sourceHash;
          if (!exact) {
            const drift = classifyNativePruneOnlyHeadDrift(b0Row, physical);
            if (!drift.ok) {
              skipped.push({
                table: tableName,
                pk: b0Row.pk,
                reason:
                  drift.reason === 'last_sequence_changed'
                    ? 'last_sequence_changed'
                    : 'target_diverged_from_imported_source',
                drift_reason: drift.reason,
                drift_field: drift.field || null,
                source_hash: sourceHash,
                target_canonical_hash: canonicalHash,
                target_physical_hash: physicalHash,
              });
              continue;
            }
            audit_reason = drift.audit_reason; // native_prune_only_drift
          }
          // Exact or prune-only: still refuse if last_sequence addresses non-B0 live event.
          const collision = headLastSequencePointsToNonB0Event(
            db,
            physical,
            b0EventsByDedupe,
            eventDef,
          );
          if (collision) {
            skipped.push({
              table: tableName,
              pk: b0Row.pk,
              reason: collision.reason,
              detail: collision.detail,
              event_dedupe_key: collision.event_dedupe_key || null,
              audit_reason: audit_reason,
              source_hash: sourceHash,
              target_physical_hash: physicalHash,
            });
            continue;
          }
        } else {
          // upstream_links: require exact afterimage
          if (physicalHash !== sourceHash && canonicalHash !== sourceHash) {
            skipped.push({
              table: tableName,
              pk: b0Row.pk,
              reason: 'target_diverged_from_imported_source',
              source_hash: sourceHash,
              target_canonical_hash: canonicalHash,
              target_physical_hash: physicalHash,
            });
            continue;
          }
        }

        pending.push({
          table: tableName,
          def,
          pk: b0Row.pk,
          physical,
          physicalHash,
          sourceHash,
          audit_reason,
          local_sequence: tableName === 'session_state_events' ? Number(physical.sequence) : null,
          expected_last_sequence_event:
            tableName === 'session_state_heads' ? snapshotLastSequenceEvent(db, physical) : null,
        });
      }
    }

    // Heads first: watch-cursor / FK blockers must not leave deleteHeadKeys claiming a head
    // that will not actually delete (avoids partial event deletes against preserved heads).
    const emitOp = (item) => {
      const op = {
        action: 'delete',
        cleanup_control_state: true,
        family: 'openclaw-state',
        store: storeRel,
        table: item.table,
        pk: item.pk,
        expected_target_hash: item.physicalHash,
        source_payload_hash: item.sourceHash,
        local_sequence: item.local_sequence,
        schema_fingerprint: fingerprint,
      };
      if (item.audit_reason) op.audit_reason = item.audit_reason;
      if (item.table === 'session_state_heads') {
        op.expected_last_sequence_event = item.expected_last_sequence_event;
        if (item.audit_reason === 'native_prune_only_drift') nativePruneOnly++;
      }
      ops.push(op);
    };
    const recordDepBlock = (item, dep) => {
      for (const b of dep.blockers) {
        dependency_blockers.push({ table: item.table, pk: item.pk, detail: b });
      }
      skipped.push({
        table: item.table,
        pk: item.pk,
        reason: 'dependency_fail_closed',
        blockers: dep.blockers,
      });
    };

    for (const item of pending.filter((p) => p.table === 'session_state_heads')) {
      const dep = assertCleanupRowDependenciesClear(db, item.table, item.physical, {
        deletingPks: new Set(),
      });
      if (!dep.ok) {
        recordDepBlock(item, dep);
        continue;
      }
      deleteHeadKeys.add(pkKey(item.pk));
      emitOp(item);
    }
    for (const item of pending.filter((p) => p.table !== 'session_state_heads')) {
      const dep = assertCleanupRowDependenciesClear(db, item.table, item.physical, {
        deletingPks: deleteHeadKeys,
      });
      if (!dep.ok) {
        recordDepBlock(item, dep);
        continue;
      }
      emitOp(item);
    }
  } finally {
    closeReadTx(db);
  }

  // Stable order: heads → events → links
  const rank = (t) =>
    t === 'session_state_heads'
      ? 0
      : t === 'session_state_events'
        ? 1
        : t === 'session_upstream_links'
          ? 2
          : 9;
  ops.sort((a, b) => rank(a.table) - rank(b.table) || pkKey(a.pk).localeCompare(pkKey(b.pk)));

  const ok = dependency_blockers.length === 0;
  return {
    tool: 'canonical-state',
    tool_version: TOOL_VERSION,
    command: 'plan-control-cleanup',
    mode: 'cleanup-control-state',
    ok,
    planned_at: new Date().toISOString(),
    store_fingerprints: { [storeRel]: fingerprint },
    summary: {
      delete: ops.length,
      skipped: skipped.length,
      dependency_blockers: dependency_blockers.length,
      native_prune_only_drift: nativePruneOnly,
      by_table: Object.fromEntries(
        CONTROL_STATE_ARCHIVE_TABLES.map((t) => [t, ops.filter((o) => o.table === t).length]),
      ),
    },
    ops,
    skipped,
    dependency_blockers,
    conflicts: dependency_blockers.map((b) => ({
      store: storeRel,
      table: b.table,
      pk: b.pk,
      reason: 'cleanup_dependency_fail_closed',
      detail: b.detail,
    })),
    preserve: [],
    note: 'Deletes only B0∖A1 control-plane rows whose target afterimage still matches imported source (heads may qualify with audit_reason=native_prune_only_drift). Never touches agent history/profiles/dreaming/KG. Never resets sqlite_sequence. No notices/send/replay. Pruned source events are already_clean.',
  };
}

function stdoutSummary(obj) {
  // Never emit row payloads / base64 on stdout (except export-stream which is a typed data channel)
  // CLI callers may exit immediately; drain the entire pipe before returning.
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const bytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
  for (let offset = 0; offset < bytes.length; )
    offset += fs.writeSync(1, bytes, offset, bytes.length - offset);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd) {
    die(
      'usage: export|export-stream|receive-stream|preflight|split-plan|plan|apply|merge|rollback|materialize|upgrade-legacy|upgrade-legacy-v4|upgrade-legacy-v5|plan-control-cleanup ...',
    );
  }
  try {
    if (cmd === 'upgrade-legacy-v4' || cmd === 'upgrade-legacy-v5' || cmd === 'upgrade-legacy') {
      if (!args.bundle || !args.out) die(`${cmd} requires --bundle and --out`);
      let fromVersion = null;
      if (cmd === 'upgrade-legacy-v4') fromVersion = 4;
      else if (cmd === 'upgrade-legacy-v5') fromVersion = 5;
      else if (args.from != null) fromVersion = Number(args.from);
      const result = upgradeLegacyBundle(args.bundle, args.out, { fromVersion, command: cmd });
      stdoutSummary(result);
      process.exit(result.ok ? 0 : 1);
      return;
    }
    if (cmd === 'plan-control-cleanup') {
      if (!args.b0 || !args.a1 || !args['target-root']) {
        die('plan-control-cleanup requires --b0 --a1 --target-root');
      }
      const plan = planControlCleanup({
        b0Bundle: args.b0,
        a1Bundle: args.a1,
        targetRoot: args['target-root'],
      });
      if (args.out) savePlan(plan, args.out);
      stdoutSummary({
        ok: plan.ok,
        command: plan.command,
        mode: plan.mode,
        summary: plan.summary,
        skipped_sample: (plan.skipped || []).slice(0, 20),
        dependency_blockers_sample: (plan.dependency_blockers || []).slice(0, 20),
        plan_path: args.out || null,
        note: plan.note,
      });
      process.exit(plan.ok ? 0 : 3);
      return;
    }
    if (cmd === 'preflight') {
      if (!args.root) die('preflight requires --root');
      const result = preflightLayout(args.root);
      stdoutSummary(result);
      process.exit(result.ok ? 0 : 1);
      return;
    }
    if (cmd === 'export') {
      if (!args.root || !args.out) die('export requires --root and --out');
      const summary = exportRoot(args.root, args.out, args.label || 'source');
      stdoutSummary(summary);
      return;
    }
    if (cmd === 'export-stream') {
      if (!args.root) die('export-stream requires --root');
      // Typed NDJSON on stdout; counts on stderr only. Peak memory bounded via iterate().
      exportStream(args.root, args.label || 'source');
      return;
    }
    if (cmd === 'receive-stream') {
      if (!args.out) die('receive-stream requires --out');
      const summary = receiveStream(args.out);
      stdoutSummary(summary);
      return;
    }
    if (cmd === 'split-plan') {
      if (!args.plan || !args.out || !args['max-bytes']) {
        die('split-plan requires --plan --out --max-bytes');
      }
      const result = splitPlan(args.plan, args.out, args['max-bytes']);
      stdoutSummary(result);
      return;
    }
    if (cmd === 'materialize') {
      if (!args.bundle || !args.out) die('materialize requires --bundle and --out');
      const result = materializeBundle(args.bundle, args.out, {
        schemaOnly: !!args['schema-only'],
      });
      stdoutSummary(result);
      return;
    }
    if (cmd === 'plan' || cmd === 'merge') {
      const mode = args.mode || (args.baseline ? 'three-way' : 'initial');
      if (mode === 'three-way' && (!args.baseline || !args.source || !args['target-root'])) {
        die('three-way requires --baseline --source --target-root');
      }
      if (mode === 'initial' && (!args.source || !args['target-root'])) {
        die('initial requires --source --target-root');
      }
      if (cmd === 'merge' && args.apply) {
        const bundleBytes = walkFiles(path.resolve(args.source)).reduce(
          (sum, file) => sum + fs.statSync(file).size,
          0,
        );
        if (bundleBytes > 64 * 1024 * 1024) {
          throw new Error(
            'refusing large inline apply: plan and split on the operator host, then apply bounded batches',
          );
        }
      }
      const baseline = args.baseline ? loadBundle(args.baseline) : null;
      const source = loadBundle(args.source);
      const plan = planMerge(baseline, source, args['target-root'], {
        mode,
        resolution: args.resolution || null,
      });
      const planPath = args.out || null;
      if (args.out) savePlan(plan, args.out);
      if (cmd === 'merge' && args.apply) {
        if (plan.format === 'plan-jsonl-v1' || plan.ops_file) {
          // in-memory plan from planMerge is fine; saved form is JSONL
        }
        const result = applyPlan(plan, args['target-root'], {
          dryRun: false,
          journalDir: args.journal || null,
        });
        stdoutSummary({
          ok: !!result.applied,
          mode,
          plan_summary: plan.summary,
          conflict_count: plan.conflicts.length,
          result: {
            applied: result.applied,
            inserts: result.inserts,
            updates: result.updates,
            journal: result.journal,
            completed_stores: result.completed_stores,
            store_statuses: result.store_statuses,
            failed_store: result.failed_store,
            status: result.status,
            error: result.error,
            recovery: result.recovery,
          },
        });
        process.exit(result.applied ? 0 : 3);
      }
      const dry = applyPlan(plan, args['target-root'], { dryRun: true });
      stdoutSummary({
        ok: plan.ok,
        mode,
        plan_summary: plan.summary,
        conflict_count: plan.conflicts.length,
        conflicts_sample: plan.conflicts.slice(0, 20).map((c) => ({
          store: c.store,
          table: c.table,
          pk: c.pk,
          reason: c.reason,
        })),
        dry_run: dry,
        plan_path: planPath,
        plan_format: planPath ? 'plan-jsonl-v1' : 'in-memory',
      });
      process.exit(plan.ok ? 0 : 3);
    }
    if (cmd === 'apply') {
      if (!args.plan || !args['target-root']) die('apply requires --plan and --target-root');
      const header = readJson(args.plan);
      if ((header.ops_file || header.format === 'plan-jsonl-v1') && !header.split) {
        stdoutSummary({
          ok: false,
          error:
            'refusing unbounded plan (ops_file/plan-jsonl-v1): run split-plan on the host and apply bounded batch-*.json with NODE_OPTIONS heap limit',
        });
        process.exit(3);
      }
      const plan = loadPlan(args.plan, { loadOps: true });
      const result = applyPlan(plan, args['target-root'], {
        dryRun: !!args['dry-run'],
        journalDir: args.journal || null,
      });
      stdoutSummary({ ok: !!result.applied || (!!result.dry_run && !result.error), result });
      process.exit(result.error ? 3 : 0);
    }
    if (cmd === 'rollback') {
      if (!args.journal || !args['target-root'])
        die('rollback requires --journal and --target-root');
      const result = rollbackJournal(args.journal, args['target-root']);
      stdoutSummary(result);
      process.exit(result.ok ? 0 : 3);
      return;
    }
    die(`unknown command ${cmd}`);
  } catch (e) {
    stdoutSummary({ ok: false, error: String(e?.message || e) });
    process.exit(1);
  }
}

function isMainModule() {
  if (process.argv[1] === '-' || process.argv[1] === '/dev/stdin') return true;
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(path.resolve(process.argv[1]));
    const metaPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return argvPath === metaPath;
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}
if (isMainModule()) main();

export {
  applyPlan,
  archiveOnlyEnforcedForVersion,
  assertCanonicalFileRel,
  CONSISTENCY_WARNING,
  CONTROL_STATE_ARCHIVE_TABLES,
  classifyPluginStateRow,
  closeReadTx,
  computeChromaLogicalCanonical,
  discoverSqlitePaths,
  EXCLUDED_PATH_RE,
  exportRoot,
  exportStream,
  FILE_INCLUDE_RE,
  loadBundle,
  loadPlan,
  loadTableFile,
  materializeBundle,
  normalizeCanonicalFileRel,
  openReadTx,
  PLUGIN_STATE_ARCHIVE,
  PLUGIN_STATE_CANONICAL,
  PLUGIN_STATE_EXCLUDE,
  planControlCleanup,
  planMerge,
  preflightLayout,
  receiveStream,
  rollbackJournal,
  savePlan,
  splitPlan,
  TABLE_SPECS,
  TOOL_VERSION,
  upgradeLegacyBundle,
  upgradeLegacyV4Bundle,
  upgradeLegacyV5Bundle,
};
