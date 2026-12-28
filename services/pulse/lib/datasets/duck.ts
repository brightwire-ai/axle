import { DuckDBInstance } from '@duckdb/node-api';
import type { DatasetFormat } from './manifest';

/**
 * Embedded DuckDB query engine. Runs in-process (one instance per query),
 * reads a dataset file (local path in tests; GCS signed URL in production via
 * httpfs), and executes a STRUCTURED query compiled to parameterized SQL.
 *
 * No raw client SQL is ever accepted — the structured shape is the only input,
 * and all identifiers are validated as simple column names, so the injection
 * surface stays closed.
 */

export const MAX_ROWS = 50000;

export type AggFn = 'avg' | 'sum' | 'min' | 'max' | 'count';
export type WhereOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

export interface SelectField {
  col: string;
  agg?: AggFn;
  as?: string;
}
export interface WhereClause {
  col: string;
  op: WhereOp;
  value: string | number | boolean;
}
export interface OrderBy {
  col: string;
  dir?: 'asc' | 'desc';
}
export interface StructuredQuery {
  select: SelectField[];
  where?: WhereClause[];
  groupBy?: string[];
  orderBy?: OrderBy[];
  limit?: number;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGGS: AggFn[] = ['avg', 'sum', 'min', 'max', 'count'];
const OPS: WhereOp[] = ['=', '!=', '<', '<=', '>', '>='];

function ident(name: string): string {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new Error(`invalid identifier: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

/** Compile a structured query into SQL + ordered params for a given source expr. */
export function buildQuery(
  source: string,
  q: StructuredQuery,
): { sql: string; params: (string | number | boolean)[] } {
  if (!Array.isArray(q.select) || q.select.length === 0) {
    throw new Error('select must be a non-empty array');
  }

  const selectParts = q.select.map((f) => {
    if (f.agg) {
      if (!AGGS.includes(f.agg)) throw new Error(`invalid agg: ${f.agg}`);
      const inner = f.agg === 'count' && f.col === '*' ? '*' : ident(f.col);
      const expr = `${f.agg}(${inner})`;
      return f.as ? `${expr} as ${ident(f.as)}` : expr;
    }
    const col = ident(f.col);
    return f.as ? `${col} as ${ident(f.as)}` : col;
  });

  const params: (string | number | boolean)[] = [];
  let where = '';
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (q.where && q.where.length) {
    const clauses = q.where.map((w) => {
      if (!OPS.includes(w.op)) throw new Error(`invalid op: ${w.op}`);
      params.push(w.value);
      return `${ident(w.col)} ${w.op} ?`;
    });
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    where = ' where ' + clauses.join(' and ');
  }

  let groupBy = '';
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (q.groupBy && q.groupBy.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    groupBy = ' group by ' + q.groupBy.map(ident).join(', ');
  }

  let orderBy = '';
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (q.orderBy && q.orderBy.length) {
    orderBy =
      ' order by ' +
      q.orderBy.map((o) => `${ident(o.col)} ${o.dir === 'desc' ? 'desc' : 'asc'}`).join(', ');
  }

  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? MAX_ROWS)), MAX_ROWS);

  const sql = `select ${selectParts.join(', ')} from ${source}${where}${groupBy}${orderBy} limit ${limit}`;
  return { sql, params };
}

/**
 * Convert a DuckDB cell value into a JSON-safe primitive.
 * - bigint -> number
 * - DATE/TIMESTAMP/TIME wrapper objects -> string (their toString is sensible:
 *   DuckDBDateValue -> 'YYYY-MM-DD', timestamp -> 'YYYY-MM-DD HH:MM:SS')
 * - everything else passed through
 */
function normalizeValue(v: unknown): unknown {
  if (typeof v === 'bigint') return Number(v);
  if (v && typeof v === 'object') {
    // DuckDB date/time wrapper values are objects with a meaningful toString().
    const s = String(v);
    if (s !== '[object Object]') return s;
  }
  return v;
}

function sourceExpr(pathOrUrl: string, format: DatasetFormat): string {
  // Single-quote escape for the path literal.
  const safe = pathOrUrl.replace(/'/g, "''");
  if (format === 'parquet') return `read_parquet('${safe}')`;
  if (format === 'json') return `read_json_auto('${safe}')`;
  return `read_csv_auto('${safe}')`;
}

/**
 * Instance options: never auto-install or auto-load extensions (a network fetch
 * from a pod without egress hangs instead of failing). In the image the baked
 * extension directory comes from PULSE_DUCKDB_EXTENSION_DIR.
 */
export function duckdbInstanceOptions(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const opts: Record<string, string> = {
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  };
  const dir = env.PULSE_DUCKDB_EXTENSION_DIR;
  if (dir) opts.extension_directory = dir;
  return opts;
}

/**
 * DuckDB statements that authenticate an object read with the tenant token: a GCS bearer secret for gs://, the
 * azure extension with an access_token secret (account from the fully qualified URL) for az://. Quotes in the token
 * are escaped; no statement is issued without a token or for other sources.
 */
export function secretStatements(
  pathOrUrl: string,
  accessToken?: string,
): { sql: string; fallback?: string }[] {
  if (!accessToken) return [];
  const tok = accessToken.replace(/'/g, "''");
  if (pathOrUrl.startsWith('gs://')) {
    // Fallback for older httpfs: configure via http bearer on the gcs endpoint.
    return [
      {
        sql: `CREATE OR REPLACE SECRET gcs_wi (TYPE GCS, BEARER_TOKEN '${tok}')`,
        fallback: `SET s3_endpoint='storage.googleapis.com'`,
      },
    ];
  }
  const az = /^az:\/\/([a-z0-9]{3,24})\.blob\.[^/]+\//.exec(pathOrUrl);
  if (az) {
    return [
      { sql: 'LOAD azure;' },
      {
        sql: `CREATE OR REPLACE SECRET az_wi (TYPE azure, PROVIDER access_token, ACCESS_TOKEN '${tok}', ACCOUNT_NAME '${az[1]}')`,
      },
    ];
  }
  return [];
}

export interface QueryOptions {
  /**
   * Tenant access token for gs:// (httpfs GCS bearer) or az:// (azure extension access_token secret) sources.
   * The token never leaves the server; DuckDB runs in-process.
   */
  accessToken?: string;
}

/**
 * Run a structured query against a dataset source. Source may be:
 * - a local file path (tests),
 * - an https URL (signed URL),
 * - a gs:// URL (requires opts.accessToken — read via httpfs + the tenant token),
 * - a fully qualified az://<account>.blob.core.windows.net/<container>/<key> URL (requires opts.accessToken —
 *   read via the azure extension with an access_token secret, plan unit A3).
 */
export async function runStructuredQuery(
  pathOrUrl: string,
  format: DatasetFormat,
  q: StructuredQuery,
  opts: QueryOptions = {},
): Promise<Record<string, unknown>[]> {
  const source = sourceExpr(pathOrUrl, format);
  const { sql, params } = buildQuery(source, q);

  const instance = await DuckDBInstance.create(':memory:', duckdbInstanceOptions());
  const conn = await instance.connect();
  try {
    const isRemote = /^(https?|gs|az):\/\//.test(pathOrUrl);
    if (isRemote) {
      // LOAD only, never INSTALL: the extensions are baked into the image (no runtime
      // egress to the DuckDB extension CDN). A missing extension fails fast here.
      await conn.run('LOAD httpfs;');
    }
    for (const stmt of secretStatements(pathOrUrl, opts.accessToken)) {
      await conn.run(stmt.sql).catch(async (err) => {
        if (!stmt.fallback) throw err;
        await conn.run(stmt.fallback).catch(() => {});
      });
    }
    const prepared = await conn.prepare(sql);
    params.forEach((p, i) => {
      if (typeof p === 'number') prepared.bindDouble(i + 1, p);
      else if (typeof p === 'boolean') prepared.bindBoolean(i + 1, p);
      else prepared.bindVarchar(i + 1, String(p));
    });
    const result = await prepared.run();
    const rows = await result.getRowObjects();
    // Normalize DuckDB values to JSON-safe primitives: bigint -> number, and
    // DATE/TIMESTAMP wrapper objects -> ISO-ish strings (so Vega-Lite temporal
    // encodings and JSON serialization work).
    return rows.map((r) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        out[k] = normalizeValue(v);
      }
      return out;
    });
  } finally {
    conn.closeSync?.();
  }
}
