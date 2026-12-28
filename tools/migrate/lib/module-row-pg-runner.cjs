'use strict';
/**
 * In-pod Planka snapshot/apply interpreter. Reads a framed statement stream on
 * stdin and answers on stdout. Credentials stay in DATABASE_URL. This file is
 * sent as `node -e` and must not write the container filesystem.
 */
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const fs = require('node:fs');

const WRITE =
  /\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|lock|call|load|replace|handler|rename|analyze|optimize|flush|outfile|dumpfile)\b/i;
const TOKENS = [
  'unclassified_tables',
  'missing_relation',
  'unsupported_pk',
  'unsupported_column_type',
  'binary_column_unsupported',
  'generated_column_unsupported',
  'trigger_fail_closed',
  'baseline_drift',
  'preservation_failed',
  'preservation_unproven',
  'cas_conflict',
  'afterimage_mismatch',
  'afterimage_missing',
  'schema_drift',
  'evidence_truncated',
  'sha256_unavailable',
  'source_write_refused',
  'read_only_violation',
  'missing_database_url',
  'unsupported_runtime',
  'partial_request',
  'sql_failed',
];

function fail(code) {
  const token = TOKENS.some((item) => code === item || code.startsWith(`${item}:`))
    ? code
    : 'sql_failed';
  try {
    process.stdout.write(`MRD_ERR\t${token}\n`);
  } catch {
    /* already failing */
  }
  try {
    process.stderr.write(`MRD_ERR\t${token}\n`);
  } catch {
    /* already failing */
  }
  process.exit(1);
}

function safeCode(err) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const msg = String((err && err.message) || '');
  for (const token of TOKENS) {
    if (token === 'sql_failed') continue;
    const matched = msg.match(new RegExp(`\\b${token}(?::([A-Za-z0-9_:,.-]+))?`));
    if (matched) return matched[1] ? `${token}:${matched[1]}` : token;
  }
  const state =
    err && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : '';
  if (state === '25006' || /read[- ]only/i.test(msg)) return 'read_only_violation';
  if (state) return `sql_failed:${state}`;
  return 'sql_failed';
}

function loadPg() {
  const files = [
    process.env.MRD_PG_PREFIX ? `${process.env.MRD_PG_PREFIX}/package.json` : '',
    '/app/package.json',
    `${process.cwd()}/package.json`,
  ].filter(Boolean);
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      return createRequire(file)('pg');
    } catch {
      /* try the next installed copy */
    }
  }
  try {
    return require('pg');
  } catch {
    fail('unsupported_runtime:pg');
  }
  return null;
}

let buf = Buffer.alloc(0);
let ended = false;
let waiter = null;
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (waiter) {
    const wake = waiter;
    waiter = null;
    wake();
  }
});
process.stdin.on('end', () => {
  ended = true;
  if (waiter) {
    const wake = waiter;
    waiter = null;
    wake();
  }
});
process.stdin.on('error', () => fail('partial_request'));

function wait() {
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

async function readExact(n) {
  while (buf.length < n) {
    if (ended) fail('partial_request');
    await wait();
  }
  const out = Buffer.from(buf.subarray(0, n));
  buf = buf.subarray(n);
  return out;
}

async function readLine() {
  for (;;) {
    const at = buf.indexOf(0x0a);
    if (at >= 0) {
      const line = buf.subarray(0, at).toString('utf8');
      buf = buf.subarray(at + 1);
      return line;
    }
    if (ended) fail('partial_request');
    await wait();
  }
}

function writeOut(data) {
  return new Promise((resolve, reject) => {
    process.stdout.write(data, (err) => (err ? reject(err) : resolve()));
  });
}

function format(result) {
  const results = Array.isArray(result) ? result : [result];
  let out = '';
  for (const one of results) {
    for (const row of one.rows || []) {
      out +=
        row.map((cell) => (cell === null || cell === undefined ? '\\N' : String(cell))).join('\t') +
        '\n';
    }
  }
  return out;
}

async function main() {
  const header = await readLine();
  const parts = header.split('\t');
  if (parts[0] !== 'MRD1' || parts.length !== 4) fail('partial_request');
  const role = parts[1];
  const mode = parts[2];
  const engine = parts[3];
  if (engine !== 'postgres') fail('unsupported_runtime:pg');
  if (!['source', 'target', 'base'].includes(role) || !['export', 'apply'].includes(mode))
    fail('partial_request');
  if (mode === 'apply' && role !== 'target') fail('source_write_refused');
  const exportMode = mode === 'export';
  const url = process.env.DATABASE_URL || process.env.PG_DATABASE_URL;
  if (!url) fail('missing_database_url');
  const pg = loadPg();
  for (const oid of [20, 21, 23, 700, 701, 1700, 114, 3802, 1082, 1114, 1184]) {
    pg.types.setTypeParser(oid, (value) => value);
  }
  const client = new pg.Client({
    connectionString: url,
    application_name: 'module-row-delta',
    statement_timeout: 120000,
  });
  try {
    await client.connect();
    await client.query(
      exportMode
        ? 'SET default_transaction_read_only = on'
        : 'SET default_transaction_read_only = off',
    );
    await client.query("SET TIME ZONE 'UTC'");
  } catch (err) {
    fail(safeCode(err));
  }
  await writeOut('MRD_READY\n');
  const hash = createHash('sha256');
  async function query(sql) {
    if (exportMode && WRITE.test(sql)) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* drop the read-only transaction */
      }
      fail('source_write_refused');
    }
    try {
      return await client.query({ text: sql, rowMode: 'array' });
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* the server already aborted it */
      }
      fail(safeCode(err));
    }
    return null;
  }
  for (;;) {
    const line = await readLine();
    if (line === 'FINISH') break;
    if (!line.startsWith('STMT\t')) fail('partial_request');
    const n = Number(line.slice(5));
    if (!Number.isInteger(n) || n < 0 || n > 256 * 1024 * 1024) fail('partial_request');
    const sql = (await readExact(n)).toString('utf8');
    const text = format(await query(sql));
    const bytes = Buffer.from(text, 'utf8');
    hash.update(bytes);
    await writeOut(`MRD_ROWS\t${bytes.length}\n`);
    await writeOut(bytes);
  }
  await writeOut(`MRD_SHA\t${hash.digest('hex')}\n`);
  try {
    await client.end();
  } catch {
    /* the proof is already out */
  }
  process.exit(0);
}

main().catch(() => fail('sql_failed'));
